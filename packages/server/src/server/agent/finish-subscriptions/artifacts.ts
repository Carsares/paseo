import { crc32 } from "node:zlib";
import { z } from "zod";

const label = z.string().min(1).max(160);
const textLimit = 4096;
const imageByteLimit = 64 * 1024;
const imageSchema = z.strictObject({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  dataBase64: z
    .string()
    .min(1)
    .max(Math.ceil(imageByteLimit / 3) * 4),
});

const textEntry = { label, text: z.string().min(1).max(textLimit) };
export const reportArtifactSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), ...textEntry }),
  z.strictObject({ kind: z.literal("diff"), ...textEntry }),
  z.strictObject({ kind: z.literal("screenshot"), label, image: imageSchema }),
]);
export type ReportArtifact = z.infer<typeof reportArtifactSchema>;

export const reportArtifactsSchema = z.array(reportArtifactSchema).min(1).max(3);
export const reportTopicEvidenceSchema = z.object({
  sessionGeneration: z.string().min(1),
  delegationMessageId: z.string().min(1),
  artifacts: reportArtifactsSchema,
});
export type ReportTopicEvidence = z.infer<typeof reportTopicEvidenceSchema>;

function allowedDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 8_388_608;
}

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function validPng(bytes: Buffer): boolean {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature)) return false;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") return false;
  if (!allowedDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;
  let imageBytes = 0;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (type === "acTL" || type === "fcTL" || type === "fdAT") return false;
    if (type === "IHDR" && offset !== 8) return false;
    if (type === "IDAT") imageBytes += size;
    if (type === "IEND") return size === 0 && end + 4 === bytes.length && imageBytes > 0;
    offset = end + 4;
  }
  return false;
}

function validJpegFrame(bytes: Buffer, offset: number, size: number): boolean {
  if (size < 11 || bytes[offset + 2] !== 8) return false;
  const components = bytes[offset + 7];
  return (
    (components === 1 || components === 3 || components === 4) &&
    size === 8 + 3 * components &&
    allowedDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
  );
}

function validJpeg(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return false;
  let frame = false;
  let scanning = false;
  let hasScanData = false;
  for (let offset = 2; offset < bytes.length; ) {
    const next = readJpegMarker(bytes, offset, scanning);
    if (!next) return false;
    const { marker } = next;
    offset = next.offset;
    if (next.hasData) hasScanData = true;
    if (marker === 0xd9) return frame && hasScanData && offset === bytes.length;
    if (scanning && inJpegScan(marker)) continue;
    scanning = false;
    const size = jpegSegmentSize(bytes, offset);
    if (!size) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (frame || !validJpegFrame(bytes, offset, size)) return false;
      frame = true;
    } else if (marker === 0xda) {
      if (!frame || !validJpegScanHeader(bytes[offset + 2], size)) return false;
      scanning = true;
    } else if (!isJpegMetadataOrTable(marker)) {
      return false;
    }
    offset += size;
  }
  return false;
}

function readJpegMarker(bytes: Buffer, offset: number, scanning: boolean) {
  const start = bytes.indexOf(0xff, offset);
  if (start < 0 || (!scanning && start !== offset)) return;
  let end = start + 1;
  while (bytes[end] === 0xff) end++;
  const marker = bytes[end];
  if (marker === undefined) return;
  return { marker, offset: end + 1, hasData: scanning && (start > offset || marker === 0) };
}

function jpegSegmentSize(bytes: Buffer, offset: number): number | undefined {
  if (offset + 2 > bytes.length) return;
  const size = bytes.readUInt16BE(offset);
  if (size >= 2 && offset + size <= bytes.length) return size;
}

function inJpegScan(marker: number): boolean {
  return marker === 0 || (marker >= 0xd0 && marker <= 0xd7);
}

function validJpegScanHeader(components: number | undefined, size: number): boolean {
  return !!components && components <= 4 && size === 6 + 2 * components;
}

function isJpegMetadataOrTable(marker: number): boolean {
  return (marker >= 0xe0 && marker <= 0xef) || [0xc4, 0xdb, 0xdd, 0xfe].includes(marker);
}

export function validReportArtifacts(artifacts: ReportArtifact[]): boolean {
  // Leave room for the summary and request envelope under the MCP HTTP JSON limit.
  return (
    Buffer.byteLength(JSON.stringify(artifacts)) <= 96 * 1024 &&
    artifacts.every(validReportArtifact)
  );
}

function validReportArtifact(artifact: ReportArtifact): boolean {
  if (Array.from(artifact.label).some((char) => char < " " || char === "\u007f")) return false;
  if (artifact.kind !== "screenshot") {
    if (Buffer.byteLength(artifact.text) > textLimit || artifact.text.includes("\0")) return false;
    return (
      artifact.kind === "file" ||
      /^--- [^\r\n]+\r?\n\+\+\+ [^\r\n]+\r?\n@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(
        artifact.text,
      )
    );
  }
  const { dataBase64, mimeType } = artifact.image;
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length > imageByteLimit || bytes.toString("base64") !== dataBase64) return false;
  return mimeType === "image/png" ? validPng(bytes) : validJpeg(bytes);
}
