'use strict';
/* Server-side face verification for signup.
 *
 * HONEST LIMITS — READ THIS BEFORE DEPLOYING:
 * - Default mode (FACE_PROVIDER=local) uses sharp only. It can prove an
 *   uploaded file is a real, non-blank, sensibly-sized JPEG/PNG/WebP
 *   image. It CANNOT prove the image shows a human face, that the two
 *   images show the SAME person, or that the face matches the declared
 *   gender. A photo of a photo, a picture of a dog, or a landscape
 *   would pass the local check if it is non-uniform. The local check
 *   exists only so the server can run with no API key at all.
 * - Full face-match at confidence >= 85 (face present in both images,
 *   same person) needs a vision AI provider:
 *   FACE_PROVIDER=openai + OPENAI_API_KEY. Then the two images are sent
 *   to the vision model, which returns a JSON verdict, and signup is
 *   rejected unless face_in_profile && face_in_selfie && same_person
 *   && confidence >= 85.
 * - Gender is self-declared and mandatory. NO mode claims to verify
 *   gender from a photo with 100% accuracy.
 * - NOTHING here gives a literal 100% guarantee. No automated check can.
 * - Face images are checked in memory and then discarded. They are
 *   never written to disk, never stored in the database, never logged.
 */

const sharp = require('sharp');

const FACE_THRESHOLD = 85;
const MIN_DIMENSION = 120; // px on the short side
const MIN_FILE_BYTES = 3 * 1024;

async function localImageCheck(buffer, label) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_FILE_BYTES) {
    return { ok: false, reason: `${label}: ছবিটি খুব ছোট বা নষ্ট` };
  }
  let meta;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    return { ok: false, reason: `${label}: ছবির ফাইলটি পড়া যায়নি` };
  }
  if (!['jpeg', 'png', 'webp'].includes(meta.format)) {
    return { ok: false, reason: `${label}: শুধু JPG, PNG বা WebP ছবি চলবে` };
  }
  if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_DIMENSION) {
    return { ok: false, reason: `${label}: ছবিটি খুব ছোট` };
  }
  // Reject blank / single-colour images (e.g. a white square). A real
  // photo has pixel variation; a blank image has (near-)zero stddev.
  let stats;
  try {
    stats = await sharp(buffer).stats();
  } catch {
    return { ok: false, reason: `${label}: ছবির ফাইলটি পড়া যায়নি` };
  }
  const maxStddev = Math.max(...stats.channels.map((c) => c.stdev));
  if (maxStddev < 5) {
    return { ok: false, reason: `${label}: ছবিতে কিছু দেখা যাচ্ছে না — ফাঁকা ছবি হবে না` };
  }
  return { ok: true };
}

async function visionCheck(profileBuf, selfieBuf) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('FACE_PROVIDER=openai কিন্তু OPENAI_API_KEY দেওয়া হয়নি');
  const model = process.env.OPENAI_VISION_MODEL || 'gpt-4o-mini';
  const toDataUrl = (buf) => `data:image/jpeg;base64,${buf.toString('base64')}`;
  // Normalise to JPEG first so the vision model always gets a valid image.
  const toJpeg = async (buf) => sharp(buf).jpeg({ quality: 80 }).toBuffer();
  const [profileJpeg, selfieJpeg] = await Promise.all([toJpeg(profileBuf), toJpeg(selfieBuf)]);

  const body = {
    model,
    response_format: { type: 'json_object' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Two images: first is a profile photo, second is a live selfie. Answer ONLY as JSON: {"face_in_profile": true/false, "face_in_selfie": true/false, "same_person": true/false, "confidence": 0-100, "reason": "short text"}. confidence = your confidence (0-100) that both images show a clear real human face and both faces are the same person. Be strict: reject if either image has no clear face, is a photo of a screen/photo, or the faces look like different people.' },
        { type: 'image_url', image_url: { url: toDataUrl(profileJpeg) } },
        { type: 'image_url', image_url: { url: toDataUrl(selfieJpeg) } },
      ],
    }],
    max_tokens: 300,
  };
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`vision API ব্যর্থ হয়েছে (HTTP ${res.status})`);
  const data = await res.json();
  let verdict;
  try {
    verdict = JSON.parse(data.choices[0].message.content);
  } catch {
    throw new Error('vision API থেকে বোঝার মতো উত্তর আসেনি');
  }
  const confidence = Number(verdict.confidence) || 0;
  if (verdict.face_in_profile && verdict.face_in_selfie && verdict.same_person && confidence >= FACE_THRESHOLD) {
    return { ok: true, confidence, mode: 'openai' };
  }
  return {
    ok: false,
    confidence,
    mode: 'openai',
    reason: verdict.reason || 'দুটি ছবিতেই আসল মানুষের মুখ স্পষ্ট থাকতে হবে',
  };
}

/* Returns { ok, confidence|null, mode, reason? }.
 * Throws on server misconfiguration (e.g. openai provider without key). */
async function verifyFace(profileBuf, selfieBuf) {
  const provider = (process.env.FACE_PROVIDER || 'local').toLowerCase();
  // Both images must at least be real, non-blank images.
  const p = await localImageCheck(profileBuf, 'প্রোফাইল ছবি');
  if (!p.ok) return { ...p, confidence: null, mode: provider };
  const s = await localImageCheck(selfieBuf, 'সেলফি');
  if (!s.ok) return { ...s, confidence: null, mode: provider };

  if (provider === 'openai') {
    return verifyFaceVision(profileBuf, selfieBuf);
  }
  if (provider !== 'local') {
    throw new Error(`অচেনা FACE_PROVIDER: ${provider}`);
  }
  // Local mode: image-format check only. See the header comment — this
  // does NOT prove a face is present or that both faces match.
  return { ok: true, confidence: null, mode: 'local' };
}

async function verifyFaceVision(profileBuf, selfieBuf) {
  return visionCheck(profileBuf, selfieBuf);
}

module.exports = { verifyFace, FACE_THRESHOLD };
