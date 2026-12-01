import type {
  ProductionLayer,
  ProductionSubtitleConfig,
  ProductionSubtitleCue
} from '../types/productionStudio';

function parseSrtTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!match) {
    // Support MM:SS.mmm VTT shorthand as well
    const shortMatch = trimmed.match(/^(\d{1,2}):(\d{2})[,.](\d{1,3})$/);
    if (!shortMatch) return null;
    const mins = Number(shortMatch[1]);
    const secs = Number(shortMatch[2]);
    const ms = Number(shortMatch[3].padEnd(3, '0').slice(0, 3));
    return (mins * 60 + secs) * 1000 + ms;
  }
  const hrs = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  const ms = Number(match[4].padEnd(3, '0').slice(0, 3));
  return (hrs * 3600 + mins * 60 + secs) * 1000 + ms;
}

function sanitizeSubtitleText(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/\r/g, '')
    .trim();
}

export function parseSrtContent(rawInput: string): ProductionSubtitleCue[] {
  const normalized = String(rawInput || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!normalized) return [];

  // Remove optional WEBVTT header
  const withoutVtt = normalized.replace(/^WEBVTT[^\n]*\n+/i, '');
  const blocks = withoutVtt.split(/\n{2,}/);
  const cues: ProductionSubtitleCue[] = [];
  let seq = 1;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;

    let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const arrowParts = lines[timeLineIdx].split('-->');
    if (arrowParts.length < 2) continue;

    const startMs = parseSrtTimestampMs(arrowParts[0]);
    const endRaw = arrowParts[1].trim().split(/\s+/)[0];
    const endMs = parseSrtTimestampMs(endRaw);
    if (startMs === null || endMs === null) continue;

    const safeStart = Math.max(0, startMs);
    const safeEnd = Math.max(safeStart + 150, endMs);
    const textLines = lines.slice(timeLineIdx + 1);
    const cleanText = sanitizeSubtitleText(textLines.join('\n'));
    if (!cleanText) continue;

    cues.push({
      id: seq++,
      startTimeMs: safeStart,
      endTimeMs: safeEnd,
      text: cleanText
    });
  }

  return cues.sort((a, b) => a.startTimeMs - b.startTimeMs);
}

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hrs = Math.floor(clamped / 3600000);
  const mins = Math.floor((clamped % 3600000) / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const remMs = clamped % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(
    2,
    '0'
  )},${String(remMs).padStart(3, '0')}`;
}

export function serializeCuesToSrt(cues: ProductionSubtitleCue[]): string {
  return cues
    .map(
      (cue, idx) =>
        `${idx + 1}\n${formatSrtTimestamp(cue.startTimeMs)} --> ${formatSrtTimestamp(
          cue.endTimeMs
        )}\n${cue.text}`
    )
    .join('\n\n');
}

export function createSubtitleTextLayersFromCues(params: {
  cues: ProductionSubtitleCue[];
  subtitleConfig: ProductionSubtitleConfig;
  sceneStartGlobalMs: number;
  sceneDurationMs: number;
  existingLayers: ProductionLayer[];
  compWidth: number;
  compHeight: number;
}): ProductionLayer[] {
  const {
    cues,
    subtitleConfig,
    sceneStartGlobalMs,
    sceneDurationMs,
    existingLayers,
    compWidth,
    compHeight
  } = params;

  const sceneEndGlobalMs = sceneStartGlobalMs + sceneDurationMs;
  const maxZ = existingLayers.reduce((m, l) => Math.max(m, l.zIndex || 0), 10);
  const width = Math.round(compWidth * 0.84);
  const x = Math.round((compWidth - width) / 2);
  const y =
    subtitleConfig.position === 'top'
      ? Math.round(compHeight * 0.08)
      : subtitleConfig.position === 'center'
      ? Math.round(compHeight * 0.44)
      : Math.round(compHeight * 0.8);

  const created: ProductionLayer[] = [];
  let z = maxZ + 1;

  for (const cue of cues) {
    // Include cues that overlap this scene's timeline range
    if (cue.endTimeMs <= sceneStartGlobalMs || cue.startTimeMs >= sceneEndGlobalMs) {
      continue;
    }
    const localStart = Math.max(0, Math.round(cue.startTimeMs - sceneStartGlobalMs));
    const localEnd = Math.min(
      sceneDurationMs,
      Math.max(localStart + 250, Math.round(cue.endTimeMs - sceneStartGlobalMs))
    );
    created.push({
      layerId: `layer_sub_${cue.id}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      type: 'text',
      name: `Subtitle #${cue.id}`,
      visible: true,
      locked: false,
      x,
      y,
      width,
      height: Math.max(90, Math.round((subtitleConfig.fontSizePx || 36) * 2.8)),
      rotationDeg: 0,
      opacity: 1,
      zIndex: z++,
      startMs: localStart,
      endMs: localEnd,
      props: {
        text: cue.text,
        fontFamily: subtitleConfig.fontFamily || 'Hind Siliguri',
        fontSize: subtitleConfig.fontSizePx || 38,
        fontWeight: 700,
        color: subtitleConfig.primaryColor || '#F4F8F5',
        backgroundColor: subtitleConfig.backgroundColor || 'rgba(11, 21, 18, 0.82)',
        textAlign: 'center',
        direction: 'auto',
        lineHeight: 1.35,
        borderRadius: 14,
        padding: 14,
        subtitleCueId: cue.id
      }
    });
  }

  return created;
}
