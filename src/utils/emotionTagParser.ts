export type RecognizedEmotionTagName =
  | 'happy'
  | 'sad'
  | 'angry'
  | 'excited'
  | 'expressive'
  | 'calm'
  | 'serious'
  | 'neutral'
  | 'whispering'
  | 'softly'
  | 'slowly'
  | 'confidently'
  | 'shouting'
  | 'pause';

export type EmotionTagCategory = 'emotion' | 'delivery' | 'timing';

export const MAX_SUPPORTED_CLONING_SCRIPT_CHARS = 12000;
export const DEFAULT_CLONING_CHUNK_MAX_CHARS = 580;

export interface EmotionTagDefinition {
  name: RecognizedEmotionTagName;
  rawTag: `[${RecognizedEmotionTagName}]`;
  token: `[${RecognizedEmotionTagName}]`;
  label: string;
  bengaliLabel: string;
  category: EmotionTagCategory;
  styleDirective: string;
  pauseDurationMs?: number;
  badgeClass: string;
  badgeColorClass: string;
  inlineHighlightClass: string;
  tempoMultiplier: number;
  volumeDeltaDb: number;
  pitchDeltaSemitones: number;
  prosodyHint: {
    tempoMultiplier: number;
    volumeDeltaDb: number;
    pitchDeltaSemitones: number;
  };
}

export const RECOGNIZED_EMOTION_TAGS: Record<RecognizedEmotionTagName, EmotionTagDefinition> = {
  happy: {
    name: 'happy',
    rawTag: '[happy]',
    token: '[happy]',
    label: 'Happy',
    bengaliLabel: 'আনন্দিত',
    category: 'emotion',
    styleDirective: 'Cheerful, warm, joyful, and upbeat vocal expression with a natural smile in the voice',
    badgeClass: 'bg-amber-500/20 text-amber-200 border-amber-400/50',
    badgeColorClass: 'bg-amber-500/20 text-amber-200 border-amber-400/50',
    inlineHighlightClass: 'bg-amber-500/25 text-amber-200 rounded px-0.5',
    tempoMultiplier: 1.04,
    volumeDeltaDb: 0.8,
    pitchDeltaSemitones: 0.4,
    prosodyHint: { tempoMultiplier: 1.04, volumeDeltaDb: 0.8, pitchDeltaSemitones: 0.4 }
  },
  sad: {
    name: 'sad',
    rawTag: '[sad]',
    token: '[sad]',
    label: 'Sad',
    bengaliLabel: 'দুঃখিত',
    category: 'emotion',
    styleDirective: 'Melancholic, sorrowful, heavy-hearted, and gentle slow-paced emotional delivery',
    badgeClass: 'bg-sky-500/20 text-sky-200 border-sky-400/50',
    badgeColorClass: 'bg-sky-500/20 text-sky-200 border-sky-400/50',
    inlineHighlightClass: 'bg-sky-500/25 text-sky-200 rounded px-0.5',
    tempoMultiplier: 0.92,
    volumeDeltaDb: -1.5,
    pitchDeltaSemitones: -0.5,
    prosodyHint: { tempoMultiplier: 0.92, volumeDeltaDb: -1.5, pitchDeltaSemitones: -0.5 }
  },
  angry: {
    name: 'angry',
    rawTag: '[angry]',
    token: '[angry]',
    label: 'Angry',
    bengaliLabel: 'রাগান্বিত',
    category: 'emotion',
    styleDirective: 'Intense, indignant, firm, and sharply articulated delivery with strong vocal tension',
    badgeClass: 'bg-rose-500/20 text-rose-200 border-rose-400/50',
    badgeColorClass: 'bg-rose-500/20 text-rose-200 border-rose-400/50',
    inlineHighlightClass: 'bg-rose-500/25 text-rose-200 rounded px-0.5',
    tempoMultiplier: 1.06,
    volumeDeltaDb: 2.0,
    pitchDeltaSemitones: 0.3,
    prosodyHint: { tempoMultiplier: 1.06, volumeDeltaDb: 2.0, pitchDeltaSemitones: 0.3 }
  },
  excited: {
    name: 'excited',
    rawTag: '[excited]',
    token: '[excited]',
    label: 'Excited',
    bengaliLabel: 'উচ্ছ্বসিত',
    category: 'emotion',
    styleDirective: 'Enthusiastic, high-energy, animated, and vibrant delivery with lively inflection',
    badgeClass: 'bg-orange-500/20 text-orange-200 border-orange-400/50',
    badgeColorClass: 'bg-orange-500/20 text-orange-200 border-orange-400/50',
    inlineHighlightClass: 'bg-orange-500/25 text-orange-200 rounded px-0.5',
    tempoMultiplier: 1.07,
    volumeDeltaDb: 1.4,
    pitchDeltaSemitones: 0.5,
    prosodyHint: { tempoMultiplier: 1.07, volumeDeltaDb: 1.4, pitchDeltaSemitones: 0.5 }
  },
  expressive: {
    name: 'expressive',
    rawTag: '[expressive]',
    token: '[expressive]',
    label: 'Expressive',
    bengaliLabel: 'আবেগপূর্ণ',
    category: 'emotion',
    styleDirective: 'Heartfelt, expressive, warm, and emotionally resonant storytelling delivery',
    badgeClass: 'bg-fuchsia-500/20 text-fuchsia-200 border-fuchsia-400/50',
    badgeColorClass: 'bg-fuchsia-500/20 text-fuchsia-200 border-fuchsia-400/50',
    inlineHighlightClass: 'bg-fuchsia-500/25 text-fuchsia-200 rounded px-0.5',
    tempoMultiplier: 0.97,
    volumeDeltaDb: 0.8,
    pitchDeltaSemitones: 0.2,
    prosodyHint: { tempoMultiplier: 0.97, volumeDeltaDb: 0.8, pitchDeltaSemitones: 0.2 }
  },
  calm: {
    name: 'calm',
    rawTag: '[calm]',
    token: '[calm]',
    label: 'Calm',
    bengaliLabel: 'শান্ত',
    category: 'emotion',
    styleDirective: 'Serene, peaceful, composed, and unhurried soothing vocal delivery',
    badgeClass: 'bg-teal-500/20 text-teal-200 border-teal-400/50',
    badgeColorClass: 'bg-teal-500/20 text-teal-200 border-teal-400/50',
    inlineHighlightClass: 'bg-teal-500/25 text-teal-200 rounded px-0.5',
    tempoMultiplier: 0.94,
    volumeDeltaDb: -0.6,
    pitchDeltaSemitones: -0.2,
    prosodyHint: { tempoMultiplier: 0.94, volumeDeltaDb: -0.6, pitchDeltaSemitones: -0.2 }
  },
  serious: {
    name: 'serious',
    rawTag: '[serious]',
    token: '[serious]',
    label: 'Serious',
    bengaliLabel: 'গম্ভীর',
    category: 'emotion',
    styleDirective: 'Grave, deep-toned, authoritative, and measured vocal delivery with rich resonance',
    badgeClass: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/50',
    badgeColorClass: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/50',
    inlineHighlightClass: 'bg-indigo-500/25 text-indigo-200 rounded px-0.5',
    tempoMultiplier: 0.95,
    volumeDeltaDb: 0.5,
    pitchDeltaSemitones: -0.4,
    prosodyHint: { tempoMultiplier: 0.95, volumeDeltaDb: 0.5, pitchDeltaSemitones: -0.4 }
  },
  neutral: {
    name: 'neutral',
    rawTag: '[neutral]',
    token: '[neutral]',
    label: 'Normal',
    bengaliLabel: 'স্বাভাবিক',
    category: 'emotion',
    styleDirective: 'Natural, balanced conversational studio delivery matching the reference speaker',
    badgeClass: 'bg-slate-500/20 text-slate-200 border-slate-400/50',
    badgeColorClass: 'bg-slate-500/20 text-slate-200 border-slate-400/50',
    inlineHighlightClass: 'bg-slate-500/25 text-slate-200 rounded px-0.5',
    tempoMultiplier: 1.0,
    volumeDeltaDb: 0,
    pitchDeltaSemitones: 0,
    prosodyHint: { tempoMultiplier: 1.0, volumeDeltaDb: 0, pitchDeltaSemitones: 0 }
  },
  whispering: {
    name: 'whispering',
    rawTag: '[whispering]',
    token: '[whispering]',
    label: 'Whispering',
    bengaliLabel: 'ফিসফিস করে',
    category: 'delivery',
    styleDirective: 'Hushed, breathy, intimate whispered delivery at a very low, close-mic vocal projection',
    badgeClass: 'bg-purple-500/20 text-purple-200 border-purple-400/50',
    badgeColorClass: 'bg-purple-500/20 text-purple-200 border-purple-400/50',
    inlineHighlightClass: 'bg-purple-500/25 text-purple-200 rounded px-0.5',
    tempoMultiplier: 0.93,
    volumeDeltaDb: -4.2,
    pitchDeltaSemitones: 0,
    prosodyHint: { tempoMultiplier: 0.93, volumeDeltaDb: -4.2, pitchDeltaSemitones: 0 }
  },
  softly: {
    name: 'softly',
    rawTag: '[softly]',
    token: '[softly]',
    label: 'Softly',
    bengaliLabel: 'কোমলভাবে',
    category: 'delivery',
    styleDirective: 'Gentle, tender, quiet, and delicately articulated soft vocal projection',
    badgeClass: 'bg-pink-500/20 text-pink-200 border-pink-400/50',
    badgeColorClass: 'bg-pink-500/20 text-pink-200 border-pink-400/50',
    inlineHighlightClass: 'bg-pink-500/25 text-pink-200 rounded px-0.5',
    tempoMultiplier: 0.95,
    volumeDeltaDb: -2.2,
    pitchDeltaSemitones: 0,
    prosodyHint: { tempoMultiplier: 0.95, volumeDeltaDb: -2.2, pitchDeltaSemitones: 0 }
  },
  slowly: {
    name: 'slowly',
    rawTag: '[slowly]',
    token: '[slowly]',
    label: 'Slowly',
    bengaliLabel: 'ধীরে',
    category: 'delivery',
    styleDirective: 'Unhurried, deliberate, clearly articulated slow-paced vocal delivery',
    badgeClass: 'bg-blue-500/20 text-blue-200 border-blue-400/50',
    badgeColorClass: 'bg-blue-500/20 text-blue-200 border-blue-400/50',
    inlineHighlightClass: 'bg-blue-500/25 text-blue-200 rounded px-0.5',
    tempoMultiplier: 0.87,
    volumeDeltaDb: 0,
    pitchDeltaSemitones: -0.1,
    prosodyHint: { tempoMultiplier: 0.87, volumeDeltaDb: 0, pitchDeltaSemitones: -0.1 }
  },
  confidently: {
    name: 'confidently',
    rawTag: '[confidently]',
    token: '[confidently]',
    label: 'Confidently',
    bengaliLabel: 'আত্মবিশ্বাসের সাথে',
    category: 'delivery',
    styleDirective: 'Assured, resonant, clear, and decisive vocal delivery with strong projection',
    badgeClass: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50',
    badgeColorClass: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50',
    inlineHighlightClass: 'bg-emerald-500/25 text-emerald-200 rounded px-0.5',
    tempoMultiplier: 1.02,
    volumeDeltaDb: 1.2,
    pitchDeltaSemitones: 0.1,
    prosodyHint: { tempoMultiplier: 1.02, volumeDeltaDb: 1.2, pitchDeltaSemitones: 0.1 }
  },
  shouting: {
    name: 'shouting',
    rawTag: '[shouting]',
    token: '[shouting]',
    label: 'Shouting',
    bengaliLabel: 'উচ্চস্বরে',
    category: 'delivery',
    styleDirective: 'Loud, emphatic, high-projection exclamatory vocal delivery with urgent energy',
    badgeClass: 'bg-red-500/20 text-red-200 border-red-400/50',
    badgeColorClass: 'bg-red-500/20 text-red-200 border-red-400/50',
    inlineHighlightClass: 'bg-red-500/25 text-red-200 rounded px-0.5',
    tempoMultiplier: 1.05,
    volumeDeltaDb: 3.0,
    pitchDeltaSemitones: 0.7,
    prosodyHint: { tempoMultiplier: 1.05, volumeDeltaDb: 3.0, pitchDeltaSemitones: 0.7 }
  },
  pause: {
    name: 'pause',
    rawTag: '[pause]',
    token: '[pause]',
    label: 'Pause (450ms)',
    bengaliLabel: 'বিরতি',
    category: 'timing',
    styleDirective: 'Explicit 450ms acoustic silence pause',
    pauseDurationMs: 450,
    badgeClass: 'bg-cyan-500/20 text-cyan-200 border-cyan-400/50',
    badgeColorClass: 'bg-cyan-500/20 text-cyan-200 border-cyan-400/50',
    inlineHighlightClass: 'bg-cyan-500/25 text-cyan-200 rounded px-0.5',
    tempoMultiplier: 1.0,
    volumeDeltaDb: 0,
    pitchDeltaSemitones: 0,
    prosodyHint: { tempoMultiplier: 1.0, volumeDeltaDb: 0, pitchDeltaSemitones: 0 }
  }
};

export const ORDERED_EMOTION_TAG_LIST: EmotionTagDefinition[] = [
  RECOGNIZED_EMOTION_TAGS.happy,
  RECOGNIZED_EMOTION_TAGS.sad,
  RECOGNIZED_EMOTION_TAGS.angry,
  RECOGNIZED_EMOTION_TAGS.excited,
  RECOGNIZED_EMOTION_TAGS.expressive,
  RECOGNIZED_EMOTION_TAGS.calm,
  RECOGNIZED_EMOTION_TAGS.serious,
  RECOGNIZED_EMOTION_TAGS.neutral,
  RECOGNIZED_EMOTION_TAGS.whispering,
  RECOGNIZED_EMOTION_TAGS.softly,
  RECOGNIZED_EMOTION_TAGS.slowly,
  RECOGNIZED_EMOTION_TAGS.confidently,
  RECOGNIZED_EMOTION_TAGS.shouting,
  RECOGNIZED_EMOTION_TAGS.pause
];

export const ALL_RECOGNIZED_TAG_LIST = ORDERED_EMOTION_TAG_LIST;

export interface ScriptEditorToken {
  id: string;
  type: 'text' | 'recognized-tag' | 'unknown-tag' | 'supported-tag' | 'pause-tag' | 'unsupported-tag';
  raw: string;
  rawText: string;
  startIndex: number;
  endIndex: number;
  recognizedName?: RecognizedEmotionTagName;
  mappedTags?: RecognizedEmotionTagName[];
  mappedPauseMs?: number;
  isNaturalDirection?: boolean;
  tagName?: string;
  tagDef?: EmotionTagDefinition;
}

export interface ParsedEmotionSpan {
  spanIndex: number;
  spokenText: string;
  activeEmotion: RecognizedEmotionTagName | null;
  activeDelivery: RecognizedEmotionTagName | null;
  activeTags: RecognizedEmotionTagName[];
  styleDirective: string;
  leadingPauseMs: number;
  trailingPauseMs: number;
}

export interface ParsedScriptAnalysis {
  rawScript: string;
  /**
   * Pure spoken text with ALL bracket tags removed and spaces normalized.
   * Guaranteed to contain zero "[...]" tag tokens.
   */
  spokenText: string;
  editorTokens: ScriptEditorToken[];
  spans: ParsedEmotionSpan[];
  emotionInstructions: {
    tag: RecognizedEmotionTagName;
    category: 'emotion' | 'delivery';
    styleDirective: string;
    appliedToExcerpt: string;
  }[];
  pauseInstructions: {
    index: number;
    durationMs: number;
    afterTextExcerpt: string;
  }[];
  recognizedTagsUsed: RecognizedEmotionTagName[];
  unsupportedTags: string[];
  charCountTotal: number;
  rawCharCount: number;
  charCountSpoken: number;
  spokenCharCount: number;
  wordCountSpoken: number;
  spokenWordCount: number;
  estimatedDurationSec: number;
}

export interface SynthesizableScriptChunk {
  chunkIndex: number;
  chunkId: string;
  totalChunks: number;
  spokenText: string;
  activeEmotion: RecognizedEmotionTagName | null;
  activeDelivery: RecognizedEmotionTagName | null;
  activeTags: RecognizedEmotionTagName[];
  styleDirective: string;
  combinedStyleDirective: string;
  leadingPauseMs: number;
  trailingPauseMs: number;
  charCount: number;
  wordCount: number;
}

export type EmotionScriptChunk = SynthesizableScriptChunk;

const BRACKET_TAG_REGEX = /\[([^\][\r\n]{1,160})\]/g;

export interface ResolvedStageDirection {
  primaryName: RecognizedEmotionTagName;
  mappedTags: RecognizedEmotionTagName[];
  pauseMs: number;
  isNaturalDirection: boolean;
}

/**
 * Resolves both canonical English tags ([happy], [sad], [pause]) and rich Bengali/multilingual
 * natural acting/stage-direction tags (e.g. [গম্ভীর, ধীর ও ভারী], [নিচু স্বরে], [দীর্ঘ বিরতি, বিষণ্ণ প্রশ্নের সুরে])
 * into canonical emotion, delivery, and pause instructions.
 */
export function resolveNaturalStageDirectionTag(rawInner: string): ResolvedStageDirection | null {
  const normalized = String(rawInner || '').trim().toLowerCase();
  if (!normalized) return null;

  if (Object.prototype.hasOwnProperty.call(RECOGNIZED_EMOTION_TAGS, normalized)) {
    const exact = normalized as RecognizedEmotionTagName;
    return {
      primaryName: exact,
      mappedTags: exact === 'pause' ? [] : [exact],
      pauseMs: exact === 'pause' ? 450 : 0,
      isNaturalDirection: false
    };
  }

  let pauseMs = 0;
  const numericPauseMatch = normalized.match(/(?:বিরতি|থেমে|pause|break|silence|রুক|विराम)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|সেকেন্ড|মিলিসেকেন্ড)?/i);
  if (numericPauseMatch) {
    const rawNum = parseFloat(numericPauseMatch[1]);
    const unit = (numericPauseMatch[2] || 'ms').toLowerCase();
    const rawMs = unit === 's' || unit === 'sec' || unit === 'সেকেন্ড' ? rawNum * 1000 : rawNum;
    if (Number.isFinite(rawMs) && rawMs > 0) {
      pauseMs = Math.max(150, Math.min(3000, Math.round(rawMs)));
    }
  } else if (/দীর্ঘ\s*বিরতি|লম্বা\s*বিরতি|long\s*pause|deep\s*pause/i.test(normalized)) {
    pauseMs = 850;
  } else if (/সামান্য\s*বিরতি|অল্প\s*বিরতি|ক্ষুদ্র\s*বিরতি|short\s*pause|brief\s*pause/i.test(normalized)) {
    pauseMs = 350;
  } else if (/বিরতি|থেমে|দম\s*নিয়ে|pause|break|silence|রুক|विराम|रुककर/i.test(normalized)) {
    pauseMs = 450;
  }

  let matchedEmotion: RecognizedEmotionTagName | null = null;
  let matchedDelivery: RecognizedEmotionTagName | null = null;

  // Emotion cues (priority ordered for nuance)
  if (/বিষণ্ণ|দুঃখ|হতাশ|কান্না|করুণ|অসহায়|বেদনা|কষ্ট|ম্লান|উদাস|ব্যথিত|দুঃখিত|অভিমান|আক্ষেপ|কাতর|মন\s*খারাপ|মনখারাপ|নিরুপায়|স্মৃতিকাতর|melanchol|sorrow|grief|sad|unhappy|heartbreak|nostalgic|wistful|उदास|दुख|करुण/i.test(normalized)) {
    matchedEmotion = 'sad';
  } else if (/ব্যঙ্গ|অনিচ্ছুক|বিরক্তি|রাগ|ক্ষোভ|অবিশ্বাস|ঠাট্টা|অবজ্ঞা|কঠোর|তিক্ত|বিদ্রূপ|কটাক্ষ|ঝাঁঝ|রুক্ষ|নাক\s*সিটকানো|irritat|annoy|sarcas|angry|furious|indignant|scorn|bitter|frustrat|गुस्सा|क्रोध|व्यंग्य/i.test(normalized)) {
    matchedEmotion = 'angry';
  } else if (/উৎসাহ|উত্তেজনা|বিস্ময়|বিস্মিত|উৎসুক|চমৎকৃত|অবাক|তাড়াহুড়ো|আগ্রহ|কৌতূহল|চমক|জরুরি|excit|eager|surpris|amazed|enthusiast|urgent|thrill|उत्साह|आश्चर्य/i.test(normalized)) {
    matchedEmotion = 'excited';
  } else if (/আবেগপূর্ণ|আবেগময়|আবেগী|আবেগঘন|হৃদয়স্পর্শী|মর্মস্পর্শী|উদ্বেলিত|আবেগে|নাটকীয়|আশাবাদী|expressive|emotional|heartfelt|passionate|dramatic|reflective|hopeful|inspir|भावुक/i.test(normalized)) {
    matchedEmotion = 'expressive';
  } else if (/হাসি|মুচকি|মজার|আনন্দ|খুশি|দুষ্টুমি|কৌতুক|উৎফুল্ল|প্রশংসা|মিষ্টি|smile|cheerful|laugh|playful|happy|joy|warm|खुश|मुस्कान|हंसी/i.test(normalized)) {
    matchedEmotion = 'happy';
  } else if (/গম্ভীর|গুরুত্ব|বিচারক|সমালোচন|কর্তৃত্ব|সতর্ক|চিন্তিত|চিন্তাশীল|উদ্দিগ্ন|উদ্বিগ্ন|দুশ্চিন্তা|ভয়|আতঙ্ক|শঙ্কা|অস্থির|ভারী|গভীর|রহস্য|সংবাদ|শক্ত|ব্যাখ্যা|serious|grave|solemn|authority|thoughtful|anxious|worried|heavy|deep\s*voice|explanat|analytic|गंभीर/i.test(normalized)) {
    matchedEmotion = 'serious';
  } else if (/শান্ত|স্থির|চুপচাপ|নিরব|নীরব|গল্প|গল্পকার|কাহিনী|বর্ণনা|অভিনয়|পর্যবেক্ষণ|ভদ্র|বিনীত|বয়স্ক|প্রবীণ|সহজ|ধীরস্থির|calm|peaceful|storytell|narration|gentle|steady|listing|matter-of-fact|observant|शांत/i.test(normalized)) {
    matchedEmotion = 'calm';
  } else if (/স্বাভাবিক|কথোপকথন|সাধারণ\s*ভাবে|নর্মাল|conversational|neutral|normal|natural\s*tone|everyday|सामान्य|स्वाभाविक/i.test(normalized)) {
    matchedEmotion = 'neutral';
  }

  // Delivery cues
  if (/ফিসফিস|গোপন|নিচু\s*স্বরে|নিচু\s*গলায়|চাপা\s*স্বরে|whisper|hushed|secret|low\s*voice|धीमे|फुसफुस/i.test(normalized)) {
    matchedDelivery = 'whispering';
  } else if (/চিৎকার|উচ্চস্বরে|উচ্চ\s*স্বরে|চেঁচিয়ে|হাঁক|দমক|shout|yell|loud|चिल्ला/i.test(normalized)) {
    matchedDelivery = 'shouting';
  } else if (/আত্মবিশ্বাস|জোর\s*দিয়ে|গুরুত্ব\s*দিয়ে|জোরালো|স্পষ্ট|দৃঢ়|সাবলীল|তাল\s*মিলিয়ে|নিশ্চিত|প্রতিজ্ঞা|শপথ|আশ্বাস|অবিচল|confident|firm|assertive|decisive|certain|emphatic|bold|strong|आत्मविश्वास/i.test(normalized)) {
    matchedDelivery = 'confidently';
  } else if (/ধীরে|ধীর|থেমে\s*থেমে|আস্তে\s*বলুন|slowly|slow\s*pace|slower|unhurried|measured|deliberate|धीरे/i.test(normalized)) {
    matchedDelivery = 'slowly';
  } else if (/নরম|কোমল|নম্র|অনুরোধ|মৃদু|আস্তে|সাবধানে|চাপা\s*রেখে|softly|soft|tender|polite|pleading|delicate|intimate|कोमल|नम्र/i.test(normalized)) {
    matchedDelivery = 'softly';
  }

  const mappedTags: RecognizedEmotionTagName[] = [];
  if (matchedEmotion) mappedTags.push(matchedEmotion);
  if (matchedDelivery) mappedTags.push(matchedDelivery);

  if (mappedTags.length === 0 && pauseMs === 0) {
    return null;
  }

  const primaryName: RecognizedEmotionTagName =
    matchedEmotion || matchedDelivery || 'pause';

  return {
    primaryName,
    mappedTags,
    pauseMs,
    isNaturalDirection: true
  };
}

/**
 * Tokenizes a raw script into lossless editor tokens (preserving every character, newline, and space)
 * so the live highlighted editor can render recognized emotion tags, pause tags, and unknown tags
 * in real time while typing or pasting.
 */
export function tokenizeScriptForLiveEditor(rawScript: string): ScriptEditorToken[] {
  const source = String(rawScript ?? '');
  if (!source) return [];

  const tokens: ScriptEditorToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const regex = new RegExp(BRACKET_TAG_REGEX.source, 'g');

  while ((match = regex.exec(source)) !== null) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;

    if (matchStart > lastIndex) {
      const slice = source.slice(lastIndex, matchStart);
      tokens.push({
        id: `txt_${lastIndex}`,
        type: 'text',
        raw: slice,
        rawText: slice,
        startIndex: lastIndex,
        endIndex: matchStart
      });
    }

    const innerRaw = match[1].trim();
    const innerNormalized = innerRaw.toLowerCase();
    const resolved = resolveNaturalStageDirectionTag(innerRaw);

    if (resolved) {
      const def = RECOGNIZED_EMOTION_TAGS[resolved.primaryName];
      tokens.push({
        id: `tag_${matchStart}`,
        type: 'recognized-tag',
        raw: match[0],
        rawText: match[0],
        startIndex: matchStart,
        endIndex: matchEnd,
        recognizedName: resolved.primaryName,
        mappedTags: resolved.mappedTags,
        mappedPauseMs: resolved.pauseMs,
        isNaturalDirection: resolved.isNaturalDirection,
        tagName: resolved.primaryName,
        tagDef: def
      });
    } else {
      tokens.push({
        id: `unk_${matchStart}`,
        type: 'unknown-tag',
        raw: match[0],
        rawText: match[0],
        startIndex: matchStart,
        endIndex: matchEnd,
        tagName: innerNormalized
      });
    }

    lastIndex = matchEnd;
  }

  if (lastIndex < source.length) {
    const tail = source.slice(lastIndex);
    tokens.push({
      id: `txt_${lastIndex}`,
      type: 'text',
      raw: tail,
      rawText: tail,
      startIndex: lastIndex,
      endIndex: source.length
    });
  }

  return tokens;
}

function buildCombinedStyleDirective(
  activeEmotion: RecognizedEmotionTagName | null,
  activeDelivery: RecognizedEmotionTagName | null
): string {
  const parts: string[] = [];
  if (activeEmotion && RECOGNIZED_EMOTION_TAGS[activeEmotion]) {
    parts.push(RECOGNIZED_EMOTION_TAGS[activeEmotion].styleDirective);
  }
  if (activeDelivery && RECOGNIZED_EMOTION_TAGS[activeDelivery]) {
    parts.push(RECOGNIZED_EMOTION_TAGS[activeDelivery].styleDirective);
  }
  return parts.length > 0
    ? parts.join('. ')
    : 'Natural, expressive, authentic studio vocal delivery matching the reference speaker.';
}

function normalizeSpokenSegmentWhitespace(raw: string): string {
  return raw
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;:!?।॥])/g, '$1')
    .trim();
}

/**
 * Parses a script containing bracketed emotion/delivery/pause tags (canonical or Bengali natural acting cues) into:
 * - spokenText (100% free of any bracket tags so TTS never speaks "[sad]" or "[happy]")
 * - spans (preserving emotion and delivery tag scope across sentences until changed)
 * - emotionInstructions
 * - pauseInstructions
 * - unsupportedTags (never silently dropped; surfaced for user warning while stripped from spokenText)
 */
export function parseEmotionTaggedScript(rawScript: string): ParsedScriptAnalysis {
  const editorTokens = tokenizeScriptForLiveEditor(rawScript);

  // State always starts clean for each independent script
  let currentEmotion: RecognizedEmotionTagName | null = null;
  let currentDelivery: RecognizedEmotionTagName | null = null;
  let pendingLeadingPauseMs = 0;
  let hasSpokenTextSinceLastNonTimingTag = false;

  const spans: ParsedEmotionSpan[] = [];
  const emotionInstructions: ParsedScriptAnalysis['emotionInstructions'] = [];
  const pauseInstructions: ParsedScriptAnalysis['pauseInstructions'] = [];
  const recognizedSet = new Set<RecognizedEmotionTagName>();
  const unsupportedSet = new Set<string>();

  let currentTextBuffer = '';

  const flushCurrentTextBuffer = () => {
    const cleaned = normalizeSpokenSegmentWhitespace(currentTextBuffer);
    currentTextBuffer = '';
    if (!cleaned) return;

    const activeTags: RecognizedEmotionTagName[] = [];
    if (currentEmotion) activeTags.push(currentEmotion);
    if (currentDelivery) activeTags.push(currentDelivery);

    const styleDirective = buildCombinedStyleDirective(currentEmotion, currentDelivery);
    const span: ParsedEmotionSpan = {
      spanIndex: spans.length,
      spokenText: cleaned,
      activeEmotion: currentEmotion,
      activeDelivery: currentDelivery,
      activeTags,
      styleDirective,
      leadingPauseMs: pendingLeadingPauseMs,
      trailingPauseMs: 0
    };
    pendingLeadingPauseMs = 0;
    spans.push(span);

    if (currentEmotion) {
      emotionInstructions.push({
        tag: currentEmotion,
        category: 'emotion',
        styleDirective: RECOGNIZED_EMOTION_TAGS[currentEmotion].styleDirective,
        appliedToExcerpt: cleaned.slice(0, 80)
      });
    }
    if (currentDelivery) {
      emotionInstructions.push({
        tag: currentDelivery,
        category: 'delivery',
        styleDirective: RECOGNIZED_EMOTION_TAGS[currentDelivery].styleDirective,
        appliedToExcerpt: cleaned.slice(0, 80)
      });
    }
  };

  for (const token of editorTokens) {
    if (token.type === 'text') {
      currentTextBuffer += token.rawText;
      if (token.rawText.trim().length > 0) {
        hasSpokenTextSinceLastNonTimingTag = true;
      }
      continue;
    }

    if (token.type === 'unknown-tag' || token.type === 'unsupported-tag') {
      unsupportedSet.add(token.rawText);
      if (currentTextBuffer.length > 0 && !/\s$/.test(currentTextBuffer)) {
        currentTextBuffer += ' ';
      }
      continue;
    }

    const mappedPauseMs = token.mappedPauseMs ?? (token.tagDef?.category === 'timing' ? token.tagDef.pauseDurationMs || 450 : 0);
    const mappedTags = token.mappedTags && token.mappedTags.length > 0
      ? token.mappedTags
      : token.tagDef && token.tagDef.category !== 'timing'
      ? [token.tagDef.name]
      : [];

    if (mappedPauseMs > 0 || mappedTags.length > 0) {
      flushCurrentTextBuffer();
    }

    if (mappedPauseMs > 0) {
      recognizedSet.add('pause');
      const lastSpan = spans[spans.length - 1];
      pauseInstructions.push({
        index: pauseInstructions.length,
        durationMs: mappedPauseMs,
        afterTextExcerpt: lastSpan ? lastSpan.spokenText.slice(-50) : '(start of script)'
      });

      if (lastSpan) {
        lastSpan.trailingPauseMs += mappedPauseMs;
      } else {
        pendingLeadingPauseMs += mappedPauseMs;
      }
    }

    if (mappedTags.length > 0) {
      if (hasSpokenTextSinceLastNonTimingTag) {
        currentEmotion = null;
        currentDelivery = null;
        hasSpokenTextSinceLastNonTimingTag = false;
      }

      for (const mappedName of mappedTags) {
        const def = RECOGNIZED_EMOTION_TAGS[mappedName];
        if (!def) continue;
        recognizedSet.add(def.name);
        if (def.name === 'neutral') {
          currentEmotion = 'neutral';
          currentDelivery = null;
        } else if (def.category === 'emotion') {
          currentEmotion = def.name;
        } else if (def.category === 'delivery') {
          currentDelivery = def.name;
        }
      }
    }
  }

  flushCurrentTextBuffer();

  if (pendingLeadingPauseMs > 0 && spans.length > 0) {
    spans[spans.length - 1].trailingPauseMs += pendingLeadingPauseMs;
    pendingLeadingPauseMs = 0;
  }

  for (const s of spans) {
    s.spokenText = s.spokenText.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const nonEmptySpans = spans.filter((s) => s.spokenText.length > 0);

  const fullSpokenText = nonEmptySpans.map((s) => s.spokenText).join(' ').replace(/\s+/g, ' ').trim();
  const charCountTotal = Array.from(String(rawScript || '')).length;
  const charCountSpoken = Array.from(fullSpokenText).length;
  const words = fullSpokenText ? fullSpokenText.split(/\s+/).filter(Boolean) : [];
  const wordCountSpoken = words.length;
  const totalPauseSec = pauseInstructions.reduce((acc, p) => acc + p.durationMs / 1000, 0);
  const estimatedDurationSec =
    wordCountSpoken > 0
      ? Math.max(1, Math.round(wordCountSpoken / 2.2 + totalPauseSec))
      : 0;

  return {
    rawScript,
    spokenText: fullSpokenText,
    editorTokens,
    spans: nonEmptySpans,
    emotionInstructions,
    pauseInstructions,
    recognizedTagsUsed: Array.from(recognizedSet),
    unsupportedTags: Array.from(unsupportedSet),
    charCountTotal,
    rawCharCount: charCountTotal,
    charCountSpoken,
    spokenCharCount: charCountSpoken,
    wordCountSpoken,
    spokenWordCount: wordCountSpoken,
    estimatedDurationSec
  };
}

function splitLongSentenceOnSafeWordBoundaries(sentence: string, maxChunkChars: number): string[] {
  const chars = Array.from(sentence.trim());
  if (chars.length <= maxChunkChars) {
    return [sentence.trim()];
  }

  const words = sentence.trim().split(/\s+/).filter(Boolean);
  const parts: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
      continue;
    }
    const candidate = `${current} ${word}`;
    if (Array.from(candidate).length <= maxChunkChars) {
      current = candidate;
    } else {
      parts.push(current);
      current = word;
    }
  }
  if (current) {
    parts.push(current);
  }
  return parts;
}

const EXTREME_ISOLATED_TAGS = new Set<RecognizedEmotionTagName>([
  'whispering',
  'shouting',
  'angry',
  'excited'
]);

function areTagListsIdentical(
  a: RecognizedEmotionTagName[],
  b: RecognizedEmotionTagName[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasExtremeIsolatedTag(tags: RecognizedEmotionTagName[]): boolean {
  return tags.some((t) => EXTREME_ISOLATED_TAGS.has(t));
}

function isNeutralTagList(tags: RecognizedEmotionTagName[]): boolean {
  return tags.length === 0 || (tags.length === 1 && tags[0] === 'neutral');
}

export function buildEmotionPreservingChunks(
  parsed: ParsedScriptAnalysis,
  sentenceSplitter: (text: string) => string[],
  maxChunkChars = DEFAULT_CLONING_CHUNK_MAX_CHARS
): SynthesizableScriptChunk[] {
  const rawChunks: Omit<SynthesizableScriptChunk, 'chunkIndex' | 'chunkId' | 'totalChunks'>[] = [];

  for (const span of parsed.spans) {
    const sentences = sentenceSplitter(span.spokenText);
    const atomicUnits: string[] = [];

    for (const sent of sentences) {
      const subUnits = splitLongSentenceOnSafeWordBoundaries(sent, maxChunkChars);
      for (const u of subUnits) {
        if (u.trim()) atomicUnits.push(u.trim());
      }
    }

    if (atomicUnits.length === 0 && span.spokenText.trim()) {
      atomicUnits.push(span.spokenText.trim());
    }

    const spanGroupedTexts: string[] = [];
    let currentGroup = '';

    for (const unit of atomicUnits) {
      if (!currentGroup) {
        currentGroup = unit;
      } else if (Array.from(`${currentGroup} ${unit}`).length <= maxChunkChars) {
        currentGroup = `${currentGroup} ${unit}`;
      } else {
        spanGroupedTexts.push(currentGroup);
        currentGroup = unit;
      }
    }
    if (currentGroup) {
      spanGroupedTexts.push(currentGroup);
    }

    for (let i = 0; i < spanGroupedTexts.length; i++) {
      const textPiece = spanGroupedTexts[i];
      rawChunks.push({
        spokenText: textPiece,
        activeEmotion: span.activeEmotion,
        activeDelivery: span.activeDelivery,
        activeTags: [...span.activeTags],
        styleDirective: span.styleDirective,
        combinedStyleDirective: span.styleDirective,
        leadingPauseMs: i === 0 ? span.leadingPauseMs : 0,
        trailingPauseMs: i === spanGroupedTexts.length - 1 ? span.trailingPauseMs : 0,
        charCount: Array.from(textPiece).length,
        wordCount: textPiece.split(/\s+/).filter(Boolean).length
      });
    }
  }

  // Coalesce ONLY adjacent same-tag (or both neutral) chunks without explicit [pause] boundaries,
  // so distinct emotion/delivery directives are NEVER flattened or dropped across transitions.
  const coalescedChunks: Omit<SynthesizableScriptChunk, 'chunkIndex' | 'chunkId' | 'totalChunks'>[] = [];
  for (const nextChunk of rawChunks) {
    const prevChunk = coalescedChunks[coalescedChunks.length - 1];
    if (!prevChunk) {
      coalescedChunks.push({ ...nextChunk, activeTags: [...nextChunk.activeTags] });
      continue;
    }

    const hasExplicitPauseBoundary =
      prevChunk.trailingPauseMs > 0 || nextChunk.leadingPauseMs > 0;
    const combinedCharCount = prevChunk.charCount + 1 + nextChunk.charCount;
    const sameTags =
      areTagListsIdentical(prevChunk.activeTags, nextChunk.activeTags) ||
      (isNeutralTagList(prevChunk.activeTags) && isNeutralTagList(nextChunk.activeTags));

    if (!hasExplicitPauseBoundary && combinedCharCount <= maxChunkChars && sameTags) {
      const mergedText = `${prevChunk.spokenText} ${nextChunk.spokenText}`;
      prevChunk.spokenText = mergedText;
      prevChunk.charCount = Array.from(mergedText).length;
      prevChunk.wordCount = prevChunk.wordCount + nextChunk.wordCount;
      prevChunk.trailingPauseMs = nextChunk.trailingPauseMs;
      continue;
    }

    coalescedChunks.push({ ...nextChunk, activeTags: [...nextChunk.activeTags] });
  }

  return coalescedChunks.map((c, idx) => ({
    ...c,
    chunkIndex: idx,
    chunkId: `chunk_${idx + 1}_${c.activeTags.join('-') || 'neutral'}`,
    totalChunks: coalescedChunks.length
  }));
}

export function verifyZeroLiteralTagsInTranscript(transcript: string): {
  passed: boolean;
  verified: boolean;
  leakedTags: string[];
} {
  const text = String(transcript || '');
  const leaked: string[] = [];

  const bracketMatches = text.match(/\[[^\]]+\]/g);
  if (bracketMatches) {
    leaked.push(...bracketMatches);
  }

  const tagNames = Object.keys(RECOGNIZED_EMOTION_TAGS);
  const lower = text.toLowerCase();
  for (const t of tagNames) {
    if (lower.includes(`[${t}]`) || lower.includes(`bracket ${t}`)) {
      leaked.push(`[${t}]`);
    }
  }

  const isClean = leaked.length === 0;
  return {
    passed: isClean,
    verified: isClean,
    leakedTags: Array.from(new Set(leaked))
  };
}
