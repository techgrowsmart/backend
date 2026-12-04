const path = require('path');
const { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } = require('fs');

// Organisation media storage service.
// Uses AWS S3 when credentials are configured, and local disk otherwise.
//
// When S3 is configured but refuses a request (revoked/quarantined key, missing
// permission, network outage) the file is written to / read from local disk instead,
// and the S3 failure is logged. A read that fails on both raises a 503 with a clear
// message instead of an anonymous 500, so the portal can tell the user what is wrong.

let s3Client = null;
let bucket = null;
let useS3 = false;
let initialised = false;

function initS3() {
  if (initialised) return;
  initialised = true;
  const hasKeys = process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.S3_BUCKET_NAME;
  if (!hasKeys) return;
  try {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3Client = new S3Client({
      region: process.env.AWS_REGION || 'eu-north-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
    bucket = process.env.S3_BUCKET_NAME;
    useS3 = true;
  } catch (err) {
    console.warn('S3 SDK not available, using local disk for organisation media:', err.message);
  }
}

const localDir = () => process.env.ORG_PORTAL_DATA_DIR || path.join(__dirname, '..', '.local-data');
const localPath = key => path.join(localDir(), key.replace(/\//g, '_'));
const isMissing = err => err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;

// Log each kind of S3 failure once a minute, not once per image request.
const lastLogged = new Map();
function logS3Failure(action, key, err) {
  const kind = `${action}:${err?.name}`;
  if (Date.now() - (lastLogged.get(kind) || 0) < 60000) return;
  lastLogged.set(kind, Date.now());
  console.error(`Organisation media: S3 ${action} failed for ${key} (${err?.name}: ${err?.message}). Using local disk instead.`);
}

function storageUnavailable(err) {
  const denied = err?.name === 'AccessDenied' || err?.$metadata?.httpStatusCode === 403;
  return Object.assign(new Error(denied
    ? 'This image is stored in S3, and the server\'s S3 access key is currently refused. Ask the administrator to renew the AWS key, or upload the image again.'
    : 'Image storage is temporarily unreachable. Please try again in a moment.'), { status: 503 });
}

function writeLocal(key, buffer) {
  const dir = localDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const filePath = localPath(key);
  writeFileSync(filePath, buffer);
  return filePath;
}

// Every file is kept on local disk as well as in S3. A key can be allowed to write but
// refused to read (AWS's compromised-key quarantine does exactly this), so a successful
// S3 upload alone does not mean the file can be shown later.
async function uploadToStorage(key, buffer, contentType) {
  initS3();
  const filePath = writeLocal(key, buffer);
  if (useS3) {
    try {
      const { PutObjectCommand } = require('@aws-sdk/client-s3');
      await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: contentType }));
      return `https://${bucket}.s3.${process.env.AWS_REGION || 'eu-north-1'}.amazonaws.com/${key}`;
    } catch (err) {
      logS3Failure('upload', key, err);
    }
  }
  return filePath;
}

async function getFromStorage(key) {
  initS3();
  // Stored keys never change content, so the local copy (when present) is always current.
  const localCopy = localPath(key);
  if (existsSync(localCopy)) return readFileSync(localCopy);
  let s3Error = null;
  if (useS3) {
    try {
      const { GetObjectCommand } = require('@aws-sdk/client-s3');
      const response = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const chunks = [];
      for await (const chunk of response.Body) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      // Keep a local copy so later reads do not depend on S3.
      try { writeLocal(key, buffer); } catch { /* disk full or read-only: serving still works */ }
      return buffer;
    } catch (err) {
      if (!isMissing(err)) { s3Error = err; logS3Failure('read', key, err); }
    }
  }
  // Uploads from the older file-based portal were saved under their bare media id.
  const legacyPath = path.join(localDir(), path.basename(key));
  if (/^[0-9a-f-]{36}$/i.test(path.basename(key)) && existsSync(legacyPath)) return readFileSync(legacyPath);
  if (s3Error) throw storageUnavailable(s3Error);
  return null;
}

async function deleteFromStorage(key) {
  initS3();
  if (useS3) {
    try {
      const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
      await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    } catch (err) {
      logS3Failure('delete', key, err);
    }
  }
  const filePath = localPath(key);
  if (existsSync(filePath)) unlinkSync(filePath);
}

function getPublicUrl(key) {
  initS3();
  if (useS3) return `https://${bucket}.s3.${process.env.AWS_REGION || 'eu-north-1'}.amazonaws.com/${key}`;
  return null;
}

// The real type of an uploaded file, read from its first bytes. The browser-supplied
// mimetype is only a claim, so uploads are checked against this before they are stored.
function detectFileType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

// Sends a stored file with headers that keep it from being sniffed as another type
// and let the static portal (a different origin) show it in <img> tags.
function sendStoredFile(res, buffer, { type, cache, filename, crossOrigin = false }) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', cache);
  if (crossOrigin) res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (filename) res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
  res.type(type).send(buffer);
}

module.exports = { uploadToStorage, getFromStorage, deleteFromStorage, getPublicUrl, detectFileType, sendStoredFile, isS3Enabled: () => { initS3(); return useS3; } };
