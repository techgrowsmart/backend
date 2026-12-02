// A compact, dependency-free PDF receipt for the separate banner payment ledger.
function bannerInvoicePdf(invoice) {
  const time = value => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  const lines = [
    'GROWSMART - BANNER ADVERTISING', 'PAYMENT INVOICE / RECEIPT',
    `Invoice: ${invoice.number}`, `Status: ${invoice.mode}`, `Paid on: ${time(invoice.paidAt)} IST`, '',
    `Billed to: ${invoice.organisation}`, `Campaign: ${invoice.campaign}`, '',
    ...invoice.items.flatMap(item => [`Banner placement: ${time(item.starts_at)} IST`, `Until: ${time(item.ends_at)} IST | 1 hour x INR ${item.rate.toFixed(2)}`]),
    '', `TOTAL PAID: INR ${invoice.total.toFixed(2)}`, '',
    `Razorpay order: ${invoice.order}`, `Payment reference: ${invoice.payment}`, '',
    'Payment category: Banner advertising only.', 'This payment does not cover an organisation subscription.',
    'No separate tax line is configured. This receipt is not a GST tax invoice.',
    ...(invoice.mode === 'TEST PAYMENT' ? ['Razorpay test transaction - no real funds collected.'] : []),
  ];
  return pdfFromLines(lines);
}

// Renders plain text lines into a minimal A4 PDF (Helvetica, auto-wrapped and paginated).
function pdfFromLines(lines) {
  const ascii = line => line.replace(/[^\x20-\x7e]/g, '?');
  const wrapped = lines.flatMap(line => {
    const value = ascii(line); const result = [];
    for (let i = 0; i < value.length; i += 85) result.push(value.slice(i, i + 85));
    return result.length ? result : [''];
  });
  const pages = [];
  for (let i = 0; i < wrapped.length; i += 44) pages.push(wrapped.slice(i, i + 44));
  const escape = value => value.replace(/([\\()])/g, '\\$1');
  const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const pageIds = [];
  for (const page of pages) {
    const pageId = objects.length + 1, streamId = pageId + 1;
    pageIds.push(pageId);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`);
    const stream = `BT /F1 11 Tf 15 TL 45 790 Td\n${page.map(line => `(${escape(line)}) Tj T*`).join('\n')}\nET`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const start = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf);
}

module.exports = { bannerInvoicePdf, pdfFromLines };
