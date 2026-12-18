import type { HardwareCapabilityReport, HardwareCodec, HardwareEncoderInfo, HardwareVendor } from '../schema/index.js';
import { runExecutable } from '../env/index.js';

export interface DetectHardwareOptions {
  timeoutMs?: number;
  skipSmokeTest?: boolean;
}

interface EncoderDescriptor {
  encoder: string;
  vendor: HardwareVendor;
  codec: HardwareCodec;
}

const VENDOR_SUFFIXES: Array<{ suffix: string; vendor: HardwareVendor; priority: number }> = [
  { suffix: '_amf', vendor: 'amd', priority: 1 },
  { suffix: '_nvenc', vendor: 'nvidia', priority: 2 },
  { suffix: '_qsv', vendor: 'intel', priority: 3 },
  { suffix: '_videotoolbox', vendor: 'apple', priority: 4 },
  { suffix: '_vaapi', vendor: 'vaapi', priority: 5 },
];

function parseEncoderLine(line: string): EncoderDescriptor | null {
  // Example: " V....D h264_amf             AMD AMF H.264 Encoder (codec h264)"
  // or:      " V..... hevc_qsv            HEVC (Intel Quick Sync Video acceleration) (codec hevc)"
  const trimmed = line.trim();
  const match = trimmed.match(/^[A-Z.]{6}\s+(\S+)\s+(.*)$/);
  if (!match) return null;
  const name = match[1] ?? '';
  const description = match[2] ?? '';
  if (!name) return null;

  let codec: HardwareCodec | null = null;
  if (/\(codec h264\)/i.test(description) || name.startsWith('h264')) codec = 'h264';
  else if (/\(codec hevc\)/i.test(description) || name.startsWith('hevc')) codec = 'hevc';
  else if (/\(codec av1\)/i.test(description) || name.startsWith('av1')) codec = 'av1';
  if (!codec) return null;

  for (const { suffix, vendor } of VENDOR_SUFFIXES) {
    if (name.endsWith(suffix)) {
      return { encoder: name, vendor, codec };
    }
  }
  return null;
}

export function extractHardwareEncoders(encodersOutput: string): EncoderDescriptor[] {
  const found = new Map<string, EncoderDescriptor>();
  for (const line of encodersOutput.split(/\r?\n/)) {
    const descriptor = parseEncoderLine(line);
    if (descriptor) found.set(descriptor.encoder, descriptor);
  }
  return [...found.values()].sort((a, b) => {
    const pa = VENDOR_SUFFIXES.find((v) => v.vendor === a.vendor)?.priority ?? 99;
    const pb = VENDOR_SUFFIXES.find((v) => v.vendor === b.vendor)?.priority ?? 99;
    if (pa !== pb) return pa - pb;
    const codecOrder: HardwareCodec[] = ['h264', 'hevc', 'av1'];
    return codecOrder.indexOf(a.codec) - codecOrder.indexOf(b.codec);
  });
}

async function smokeTestEncoder(
  ffmpegPath: string,
  encoder: string,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = Date.now();
  try {
    await runExecutable(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:d=0.1',
        '-frames:v',
        '1',
        '-c:v',
        encoder,
        '-f',
        'null',
        '-',
      ],
      { timeoutMs, maxBuffer: 2 * 1024 * 1024 },
    );
    return { ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const err = error as { stderr?: string; stdout?: string; message?: string; killed?: boolean };
    const raw = `${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.message ?? ''}`.trim();
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const message = lines.slice(-3).join(' | ') || 'encoder smoke test failed';
    return { ok: false, latencyMs, error: message.slice(0, 500) };
  }
}

export async function detectHardwareCapabilities(
  ffmpegPath: string,
  options: DetectHardwareOptions = {},
): Promise<HardwareCapabilityReport> {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const skipSmokeTest = options.skipSmokeTest ?? false;

  const { stdout, stderr } = await runExecutable(ffmpegPath, ['-hide_banner', '-encoders'], {
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const combined = `${stdout}\n${stderr}`;
  const candidates = extractHardwareEncoders(combined);

  const tested: HardwareEncoderInfo[] = [];
  for (const candidate of candidates) {
    if (skipSmokeTest) {
      const info: HardwareEncoderInfo = {
        encoder: candidate.encoder,
        vendor: candidate.vendor,
        codec: candidate.codec,
        available: false,
        error: 'smoke test skipped',
      };
      tested.push(info);
      continue;
    }
    const result = await smokeTestEncoder(ffmpegPath, candidate.encoder, timeoutMs);
    const info: HardwareEncoderInfo = {
      encoder: candidate.encoder,
      vendor: candidate.vendor,
      codec: candidate.codec,
      available: result.ok,
      probeLatencyMs: result.latencyMs,
    };
    if (!result.ok && result.error) info.error = result.error;
    tested.push(info);
  }

  const working = tested.filter((enc) => enc.available);
  const pick = (codec: HardwareCodec, softwareFallback: string): string => {
    const found = working.find((enc) => enc.codec === codec);
    return found ? found.encoder : softwareFallback;
  };

  return {
    probedAt: new Date().toISOString(),
    workingEncoders: working,
    testedEncoders: tested,
    preferredH264Encoder: pick('h264', 'libx264'),
    preferredHevcEncoder: pick('hevc', 'libx265'),
  };
}
