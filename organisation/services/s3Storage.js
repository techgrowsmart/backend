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

async function uploadToStorage(key, buffer, contentType) {
  initS3();
  if (useS3) {
    try {
      const { PutObjectCommand } = require('@aws-sdk/client-s3');
      await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: contentType }));
      return `https://${bucket}.s3.${process.env.AWS_REGION || 'eu-north-1'}.amazonaws.com/${key}`;
    } catch (err) {
      logS3Failure('upload', key, err);
    }
  }
  return writeLocal(key, buffer);
}

async function getFromStorage(key) {
  initS3();
  let s3Error = null;
  if (useS3) {
    try {
      const { GetObjectCommand } = require('@aws-sdk/client-s3');
      const response = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const chunks = [];
      for await (const chunk of response.Body) chunks.push(chunk);
      return Buffer.concat(chunks);
    } catch (err) {
      if (!isMissing(err)) { s3Error = err; logS3Failure('read', key, err); }
    }
  }
  const filePath = localPath(key);
  if (existsSync(filePath)) return readFileSync(filePath);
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

module.exports = { uploadToStorage, getFromStorage, deleteFromStorage, getPublicUrl, isS3Enabled: () => { initS3(); return useS3; } };
