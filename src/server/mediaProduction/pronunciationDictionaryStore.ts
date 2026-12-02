import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  fetchEncryptedVaultBlobFromFirestore,
  loadEncryptedBlobFromWorkspaceSeedSync,
  persistEncryptedVaultBlobToFirestore,
  saveEncryptedBlobToWorkspaceSeedSync
} from '../persistentWorkspaceVault.ts';
import { resolveVoiceLabStoragePaths } from '../storagePaths.ts';

export type LexiconLanguageCode = 'bn' | 'ar' | 'en' | 'hi' | 'mixed';
export type PronunciationLanguage = LexiconLanguageCode;
export type LexiconCategory =
  | 'bengali'
  | 'arabic'
  | 'islamic'
  | 'english'
  | 'hindi'
  | 'name'
  | 'technical'
  | 'custom';
export type PronunciationCategory = LexiconCategory;

export interface PronunciationDictionaryEntry {
  entryId: string;
  originalWord: string;
  preferredPronunciation: string;
  phoneticGuide: string;
  language: LexiconLanguageCode;
  category: LexiconCategory;
  context?: string;
  preferredSpelling?: string;
  notes?: string;
  approved: boolean;
  isSystemSeed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PronunciationApplicationResult {
  /** Exact original display/subtitle script — NEVER mutated */
  originalScript: string;
  /** Spoken TTS input script with approved pronunciation guidance applied */
  spokenScript: string;
  appliedEntries: Array<{
    entryId: string;
    originalWord: string;
    preferredPronunciation: string;
    language: LexiconLanguageCode;
    category: LexiconCategory;
  }>;
  suggestedMissingEntries: Array<{
    word: string;
    reason: string;
    suggestedLanguage: LexiconLanguageCode;
  }>;
}

export type PronunciationApplyResult = PronunciationApplicationResult;

interface ActorDictionaryFile {
  schemaVersion: 1;
  actorKey: string;
  updatedAt: string;
  entries: PronunciationDictionaryEntry[];
}

const SEED_ISO = '2026-12-01T00:00:00.000Z';

export const SYSTEM_SEED_PRONUNCIATION_ENTRIES: PronunciationDictionaryEntry[] = [
  // Bengali words & commonly mispronounced conjuncts
  {
    entryId: 'lex_bn_samanya',
    originalWord: 'সামান্য',
    preferredPronunciation: 'সামান্য',
    phoneticGuide: 'শা-মান্-নো (/ʃamanno/)',
    language: 'bn',
    category: 'bengali',
    context: 'Standard Bengali adjective (slight / a little)',
    preferredSpelling: 'সামান্য',
    notes: 'Preserve আ-কার + য-ফলা gemination; never collapse to সমান.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_bn_ashole',
    originalWord: 'আসলে',
    preferredPronunciation: 'আসলে',
    phoneticGuide: 'আ-শো-লে (/aʃole/)',
    language: 'bn',
    category: 'bengali',
    context: 'Discourse marker meaning actually / in fact',
    preferredSpelling: 'আসলে',
    notes: 'Keep medial schwa clear.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_bn_projukti',
    originalWord: 'প্রযুক্তি',
    preferredPronunciation: 'প্রযুক্তি',
    phoneticGuide: 'প্রো-জুক্-তি (/prodʒukti/)',
    language: 'bn',
    category: 'bengali',
    context: 'Technology in Bengali',
    preferredSpelling: 'প্রযুক্তি',
    notes: 'Clear initial প্রো and ক্তি cluster.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  // Islamic & Arabic terminology in Bengali/English narration
  {
    entryId: 'lex_isl_salam_bn',
    originalWord: 'আসসালামু আলাইকুম',
    preferredPronunciation: 'আস-সালামু আলাইকুম',
    phoneticGuide: 'আস-সা-লা-মু আ-লাই-কুম (/as-salaːmu ʕalajkum/)',
    language: 'ar',
    category: 'islamic',
    context: 'Islamic greeting in Bengali scripts',
    preferredSpelling: 'আসসালামু আলাইকুম',
    notes: 'Smooth geminated স and clear আলাইকুম ending.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_bismillah_bn',
    originalWord: 'বিসমিল্লাহির রাহমানির রাহিম',
    preferredPronunciation: 'বিসমিল্লাহির রাহমানির রাহীম',
    phoneticGuide: 'বিস্-মিল্-লা-হির রাহ্-মা-নির রা-হীম',
    language: 'ar',
    category: 'islamic',
    context: 'Opening invocation',
    preferredSpelling: 'বিসমিল্লাহির রাহমানির রাহিম',
    notes: 'Elongated রাহীম cadence.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_alhamdulillah_bn',
    originalWord: 'আলহামদুলিল্লাহ',
    preferredPronunciation: 'আলহামদু লিল্লাহ',
    phoneticGuide: 'আল্-হাম্-দু লিল্-লাহ্',
    language: 'ar',
    category: 'islamic',
    context: 'Praise be to Allah',
    preferredSpelling: 'আলহামদুলিল্লাহ',
    notes: 'Clear syllable separation between হামদু and লিল্লাহ.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_subhanallah_bn',
    originalWord: 'সুবহানাল্লাহ',
    preferredPronunciation: 'সুবহানা ল্লাহ',
    phoneticGuide: 'সুব্-হা-নাল্-লাহ্',
    language: 'ar',
    category: 'islamic',
    context: 'Glory be to Allah',
    preferredSpelling: 'সুবহানাল্লাহ',
    notes: 'Clear হ articulation.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_inshallah_bn',
    originalWord: 'ইনশাআল্লাহ',
    preferredPronunciation: 'ইনশা আল্লাহ',
    phoneticGuide: 'ইন্-শা আল্-লাহ্',
    language: 'ar',
    category: 'islamic',
    context: 'If Allah wills',
    preferredSpelling: 'ইনশাআল্লাহ',
    notes: 'Avoid merging শাআ into a flat vowel.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_mashaallah_bn',
    originalWord: 'মাশাআল্লাহ',
    preferredPronunciation: 'মাশা আল্লাহ',
    phoneticGuide: 'মা-শা আল্-লাহ্',
    language: 'ar',
    category: 'islamic',
    context: 'As Allah has willed',
    preferredSpelling: 'মাশাআল্লাহ',
    notes: 'Clean two-part cadence.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_quran_bn',
    originalWord: 'কুরআন',
    preferredPronunciation: 'কুর-আন',
    phoneticGuide: 'কুর-আন (/qurʔaːn/)',
    language: 'ar',
    category: 'islamic',
    context: 'The Noble Quran',
    preferredSpelling: 'কুরআন',
    notes: 'Keep subtle glottal pause between কুর and আন.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_isl_rasulullah_bn',
    originalWord: 'রাসূলুল্লাহ',
    preferredPronunciation: 'রাসূলু ল্লাহ',
    phoneticGuide: 'রা-সূ-লুল্-লাহ্',
    language: 'ar',
    category: 'islamic',
    context: 'Messenger of Allah',
    preferredSpelling: 'রাসূলুল্লাহ',
    notes: 'Preserve long vowel সূ.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  // Technical & brand names in Bengali/English mixed narration
  {
    entryId: 'lex_tech_voicelab_en',
    originalWord: 'VoiceLab AI',
    preferredPronunciation: 'ভয়েসল্যাব এআই',
    phoneticGuide: 'ভয়েস-ল্যাব এ-আই (/vɔɪslæb eɪ aɪ/)',
    language: 'mixed',
    category: 'technical',
    context: 'Application brand name inside Bengali narration',
    preferredSpelling: 'VoiceLab AI',
    notes: 'Spoken smoothly in Bengali TTS without awkward English spelling-out.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_tech_voicelab_upper',
    originalWord: 'VOICELAB AI',
    preferredPronunciation: 'ভয়েসল্যাব এআই',
    phoneticGuide: 'ভয়েস-ল্যাব এ-আই',
    language: 'mixed',
    category: 'technical',
    context: 'Uppercase brand name',
    preferredSpelling: 'VOICELAB AI',
    notes: 'Prevent TTS from spelling V-O-I-C-E-L-A-B letter by letter.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_tech_ffmpeg',
    originalWord: 'FFmpeg',
    preferredPronunciation: 'এফ-এফ-এমপেগ',
    phoneticGuide: 'এফ-এফ-এম-পেগ (/ɛf ɛf ɛm pɛɡ/)',
    language: 'mixed',
    category: 'technical',
    context: 'Media rendering engine',
    preferredSpelling: 'FFmpeg',
    notes: 'Pronounced F-F-M-peg.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_tech_srt',
    originalWord: 'SRT',
    preferredPronunciation: 'এস-আর-টি',
    phoneticGuide: 'এস-আর-টি (/ɛs ɑːr tiː/)',
    language: 'mixed',
    category: 'technical',
    context: 'SubRip subtitle format',
    preferredSpelling: 'SRT',
    notes: 'Spell acronym clearly.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_tech_mp4',
    originalWord: 'MP4',
    preferredPronunciation: 'এমপি-ফোর',
    phoneticGuide: 'এম-পি-ফোর (/ɛm piː fɔːr/)',
    language: 'mixed',
    category: 'technical',
    context: 'Video container format',
    preferredSpelling: 'MP4',
    notes: 'Natural spoken pronunciation in Bengali/English.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_tech_api',
    originalWord: 'API',
    preferredPronunciation: 'এপিআই',
    phoneticGuide: 'এ-পি-আই (/eɪ piː aɪ/)',
    language: 'mixed',
    category: 'technical',
    context: 'Application Programming Interface',
    preferredSpelling: 'API',
    notes: 'Acronym pronunciation.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  },
  {
    entryId: 'lex_hi_namaste',
    originalWord: 'नमस्ते',
    preferredPronunciation: 'नमस्ते',
    phoneticGuide: 'ন-মস্-তে (/nəməsteː/)',
    language: 'hi',
    category: 'hindi',
    context: 'Standard Hindi greeting',
    preferredSpelling: 'नमस्ते',
    notes: 'Clear syllable stress.',
    approved: true,
    isSystemSeed: true,
    createdAt: SEED_ISO,
    updatedAt: SEED_ISO
  }
];

function resolveActorKey(actor: CallerActorContext): string {
  if (actor.uid) return `uid_${actor.uid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)}`;
  if (actor.sessionId) return `sid_${actor.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)}`;
  return 'anon_default';
}

function getDictFilePath(actorKey: string): string {
  const dir = path.join(resolveVoiceLabStoragePaths().rootDir, 'production_studio', 'pronunciation_lexicon');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${actorKey}.json`);
}

function getDictVaultSlotKey(actorKey: string): string {
  return `pron_dict_${actorKey}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

function readActorCustomEntries(actor: CallerActorContext): PronunciationDictionaryEntry[] {
  const actorKey = resolveActorKey(actor);
  const filePath = getDictFilePath(actorKey);
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ActorDictionaryFile;
      if (Array.isArray(parsed?.entries)) return parsed.entries;
    } catch {
      // Fallback to seed vault
    }
  }
  const seed = loadEncryptedBlobFromWorkspaceSeedSync<ActorDictionaryFile>({
    slotKey: getDictVaultSlotKey(actorKey),
    vaultCategory: 'production_projects',
    ownerKey: actorKey
  });
  if (seed && Array.isArray(seed.entries)) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(seed, null, 2), 'utf8');
    } catch {
      // ignore
    }
    return seed.entries;
  }
  return [];
}

async function writeActorCustomEntries(
  actor: CallerActorContext,
  entries: PronunciationDictionaryEntry[]
): Promise<void> {
  const actorKey = resolveActorKey(actor);
  const filePath = getDictFilePath(actorKey);
  const payload: ActorDictionaryFile = {
    schemaVersion: 1,
    actorKey,
    updatedAt: new Date().toISOString(),
    entries
  };
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.promises.rename(tmpPath, filePath);

  const slotKey = getDictVaultSlotKey(actorKey);
  try {
    saveEncryptedBlobToWorkspaceSeedSync({
      slotKey,
      vaultCategory: 'production_projects',
      ownerKey: actorKey,
      payload
    });
  } catch {
    // Non-fatal
  }

  if (actor.uid && actor.firebaseIdToken) {
    void persistEncryptedVaultBlobToFirestore({
      actor,
      blobId: slotKey,
      vaultCategory: 'production_projects',
      payload
    }).catch(() => {});
  }
}

export async function hydratePronunciationDictionaryForActor(
  actor: CallerActorContext
): Promise<PronunciationDictionaryEntry[]> {
  const actorKey = resolveActorKey(actor);
  const filePath = getDictFilePath(actorKey);
  if (!fs.existsSync(filePath) && actor.uid && actor.firebaseIdToken) {
    const cloud = await fetchEncryptedVaultBlobFromFirestore<ActorDictionaryFile>({
      actor,
      blobId: getDictVaultSlotKey(actorKey),
      vaultCategory: 'production_projects'
    });
    if (cloud && Array.isArray(cloud.entries)) {
      await writeActorCustomEntries(actor, cloud.entries).catch(() => {});
    }
  }
  return listPronunciationDictionaryForActor(actor);
}

export function listPronunciationDictionaryForActor(
  actor: CallerActorContext,
  filters?: { language?: string; category?: string; query?: string }
): PronunciationDictionaryEntry[] {
  const custom = readActorCustomEntries(actor);
  const byOriginal = new Map<string, PronunciationDictionaryEntry>();
  for (const seed of SYSTEM_SEED_PRONUNCIATION_ENTRIES) {
    byOriginal.set(seed.originalWord.toLowerCase(), seed);
  }
  for (const entry of custom) {
    byOriginal.set(entry.originalWord.toLowerCase(), entry);
  }

  let list = Array.from(byOriginal.values());
  if (filters?.language && filters.language !== 'all') {
    const lang = filters.language.toLowerCase();
    list = list.filter((e) => e.language === lang || e.language === 'mixed');
  }
  if (filters?.category && filters.category !== 'all') {
    const cat = filters.category.toLowerCase();
    list = list.filter((e) => e.category === cat);
  }
  if (filters?.query && filters.query.trim()) {
    const q = filters.query.trim().toLowerCase();
    list = list.filter(
      (e) =>
        e.originalWord.toLowerCase().includes(q) ||
        e.preferredPronunciation.toLowerCase().includes(q) ||
        e.phoneticGuide.toLowerCase().includes(q) ||
        (e.notes || '').toLowerCase().includes(q)
    );
  }
  return list.sort((a, b) => Number(a.isSystemSeed) - Number(b.isSystemSeed) || b.updatedAt.localeCompare(a.updatedAt));
}

export const listPronunciationEntriesForActor = listPronunciationDictionaryForActor;

export async function upsertPronunciationEntryForActor(
  actor: CallerActorContext,
  input: {
    entryId?: string;
    originalWord: string;
    preferredPronunciation: string;
    phoneticGuide?: string;
    language?: LexiconLanguageCode;
    category?: LexiconCategory;
    context?: string;
    preferredSpelling?: string;
    notes?: string;
    approved?: boolean;
  }
): Promise<PronunciationDictionaryEntry> {
  const originalWord = String(input.originalWord || '').trim().slice(0, 120);
  const preferredPronunciation = String(input.preferredPronunciation || '').trim().slice(0, 160);
  if (!originalWord || !preferredPronunciation) {
    throw new Error('Both originalWord and preferredPronunciation are required.');
  }
  const nowIso = new Date().toISOString();
  const custom = readActorCustomEntries(actor);

  const existingIdx = custom.findIndex(
    (e) =>
      (input.entryId && e.entryId === input.entryId) ||
      e.originalWord.toLowerCase() === originalWord.toLowerCase()
  );

  const validLangs: LexiconLanguageCode[] = ['bn', 'ar', 'en', 'hi', 'mixed'];
  const validCats: LexiconCategory[] = [
    'bengali',
    'arabic',
    'islamic',
    'english',
    'hindi',
    'name',
    'technical',
    'custom'
  ];

  const entry: PronunciationDictionaryEntry = {
    entryId:
      existingIdx >= 0
        ? custom[existingIdx].entryId
        : `lex_u_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    originalWord,
    preferredPronunciation,
    phoneticGuide: String(input.phoneticGuide || preferredPronunciation).trim().slice(0, 180),
    language: validLangs.includes(input.language as LexiconLanguageCode)
      ? (input.language as LexiconLanguageCode)
      : /[\u0980-\u09FF]/.test(originalWord)
        ? 'bn'
        : /[\u0900-\u097F]/.test(originalWord)
          ? 'hi'
          : /[\u0600-\u06FF]/.test(originalWord)
            ? 'ar'
            : 'mixed',
    category: validCats.includes(input.category as LexiconCategory)
      ? (input.category as LexiconCategory)
      : 'custom',
    context: input.context ? String(input.context).trim().slice(0, 200) : undefined,
    preferredSpelling: input.preferredSpelling
      ? String(input.preferredSpelling).trim().slice(0, 120)
      : originalWord,
    notes: input.notes ? String(input.notes).trim().slice(0, 300) : undefined,
    approved: input.approved !== false,
    isSystemSeed: false,
    createdAt: existingIdx >= 0 ? custom[existingIdx].createdAt : nowIso,
    updatedAt: nowIso
  };

  if (existingIdx >= 0) {
    custom[existingIdx] = entry;
  } else {
    custom.unshift(entry);
  }
  await writeActorCustomEntries(actor, custom.slice(0, 500));
  return entry;
}

export async function deletePronunciationEntryForActor(
  actor: CallerActorContext,
  entryId: string
): Promise<boolean> {
  const custom = readActorCustomEntries(actor);
  const next = custom.filter((e) => e.entryId !== entryId);
  if (next.length === custom.length) return false;
  await writeActorCustomEntries(actor, next);
  return true;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Applies approved Pronunciation Dictionary entries ONLY to the spoken TTS string while keeping
 * `originalScript` 100% untouched for display, project scripts, and subtitles.
 * Also suggests potentially tricky missing terms (acronyms, mixed-script technical terms, proper nouns).
 */
export function applyPronunciationLexiconForTts(
  originalScript: string,
  actor: CallerActorContext,
  targetLanguage: 'bn' | 'hi' | 'en' | 'ar' = 'bn'
): PronunciationApplicationResult {
  const cleanOriginal = String(originalScript || '');
  const entries = listPronunciationDictionaryForActor(actor).filter((e) => e.approved);
  // Apply longest phrases first so multi-word phrases like "VoiceLab AI" match before single tokens
  const sorted = [...entries].sort((a, b) => b.originalWord.length - a.originalWord.length);

  let spokenScript = cleanOriginal;
  const appliedEntries: PronunciationApplicationResult['appliedEntries'] = [];
  const matchedLower = new Set<string>();

  for (const entry of sorted) {
    // Only apply Bengali phonetic replacements for English/mixed words when narrating in Bengali
    const isLatinOriginal = /^[a-zA-Z0-9._\-\s/]+$/.test(entry.originalWord);
    const isBengaliReplacement = /[\u0980-\u09FF]/.test(entry.preferredPronunciation);
    if (targetLanguage === 'en' && isLatinOriginal && isBengaliReplacement) {
      continue;
    }

    const pattern = isLatinOriginal
      ? new RegExp(`\\b${escapeRegex(entry.originalWord)}\\b`, 'gi')
      : new RegExp(escapeRegex(entry.originalWord), 'g');

    if (pattern.test(spokenScript)) {
      if (entry.preferredPronunciation !== entry.originalWord) {
        spokenScript = spokenScript.replace(pattern, entry.preferredPronunciation);
      }
      appliedEntries.push({
        entryId: entry.entryId,
        originalWord: entry.originalWord,
        preferredPronunciation: entry.preferredPronunciation,
        language: entry.language,
        category: entry.category
      });
      matchedLower.add(entry.originalWord.toLowerCase());
    }
  }

  // Suggest missing dictionary entries for mixed-script Latin acronyms / technical words in Bengali/Hindi scripts
  const suggestedMissingEntries: PronunciationApplicationResult['suggestedMissingEntries'] = [];
  const seenSuggested = new Set<string>();
  const hasIndic = /[\u0980-\u09FF\u0900-\u097F]/.test(cleanOriginal);

  if (hasIndic) {
    const latinMatches = cleanOriginal.match(/\b[A-Za-z][A-Za-z0-9\-]{2,24}\b/g) || [];
    for (const token of latinMatches) {
      const lower = token.toLowerCase();
      if (matchedLower.has(lower) || seenSuggested.has(lower)) continue;
      const isAcronym = /^[A-Z0-9]{2,8}$/.test(token);
      const isCamel = /[a-z][A-Z]/.test(token);
      if (isAcronym || isCamel || token.length >= 5) {
        seenSuggested.add(lower);
        suggestedMissingEntries.push({
          word: token,
          reason: isAcronym
            ? 'English acronym inside Indic script — adding Bengali phonetic spelling prevents letter-by-letter distortion.'
            : 'Mixed-script English/technical term — adding a custom pronunciation ensures natural delivery.',
          suggestedLanguage: 'mixed'
        });
      }
      if (suggestedMissingEntries.length >= 8) break;
    }
  }

  return {
    originalScript: cleanOriginal,
    spokenScript,
    appliedEntries,
    suggestedMissingEntries
  };
}
