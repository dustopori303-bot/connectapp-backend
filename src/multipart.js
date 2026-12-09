'use strict';
/* Minimal multipart/form-data parser (no dependency).
 * Returns { fields: {name: string}, files: {name: {filename, mime, data: Buffer}} }.
 * Enforces a per-file size limit; throws on malformed bodies. */

function parseMultipart(buffer, contentType, maxFileBytes) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!m) throw new Error('multipart boundary পাওয়া যায়নি');
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  const fields = {};
  const files = {};

  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    let pos = start + boundary.length;
    if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) break; // -- (end)
    if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) pos += 2;
    const headerEnd = buffer.indexOf('\r\n\r\n', pos);
    if (headerEnd === -1) break;
    const headers = buffer.slice(pos, headerEnd).toString('utf8');
    const nameMatch = /name="([^"]+)"/.exec(headers);
    if (!nameMatch) break;
    const name = nameMatch[1];
    const fileMatch = /filename="([^"]*)"/.exec(headers);
    const mimeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
    const dataStart = headerEnd + 4;
    let dataEnd = buffer.indexOf(boundary, dataStart);
    if (dataEnd === -1) break;
    // Strip the CRLF before the boundary.
    if (buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) dataEnd -= 2;
    const data = buffer.slice(dataStart, dataEnd);
    if (fileMatch && fileMatch[1]) {
      if (data.length > maxFileBytes) throw new Error(`ফাইলটি সর্বোচ্চ ${Math.round(maxFileBytes / 1024 / 1024)} MB হতে পারবে`);
      files[name] = {
        filename: fileMatch[1],
        mime: (mimeMatch && mimeMatch[1].trim()) || 'application/octet-stream',
        data,
      };
    } else {
      fields[name] = data.toString('utf8');
    }
    start = buffer.indexOf(boundary, dataEnd);
  }
  return { fields, files };
}

module.exports = { parseMultipart };
