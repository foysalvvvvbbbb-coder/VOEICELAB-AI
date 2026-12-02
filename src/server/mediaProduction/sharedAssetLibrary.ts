import type { ProductionAssetRef, ProductionLayer } from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  getProductionProjectForActor,
  saveProjectAssetForActor,
  updateProductionProject
} from '../productionStudioStore.ts';

export type SharedAssetCategory =
  | 'backgrounds'
  | 'gradients-textures'
  | 'motion-graphics'
  | 'title-templates'
  | 'lower-thirds'
  | 'icons-indicators'
  | 'decorative-elements'
  | 'transition-overlays'
  | 'scene-templates'
  | 'typography-styles'
  | 'intro-outro';

export interface SharedLibraryAsset {
  libraryAssetId: string;
  name: string;
  category: SharedAssetCategory;
  kind: 'image' | 'svg';
  description: string;
  tags: string[];
  width: number;
  height: number;
  license: 'VoiceLab Studio Original (Royalty-Free / CC0)';
  isSharedLibrary: true;
  deletableByAgent: false;
  svgMarkup: string;
  recommendedLayerRole: 'background' | 'overlay' | 'title' | 'lower-third' | 'icon' | 'frame';
  typographyPreset?: {
    fontFamily: string;
    titleColor: string;
    subtitleColor: string;
    accentColor: string;
    backgroundTint: string;
  };
}

export const SHARED_STARTER_ASSET_LIBRARY: SharedLibraryAsset[] = [
  // 1. Backgrounds
  {
    libraryAssetId: 'lib_bg_emerald_horizon',
    name: 'Emerald Studio Horizon Backdrop',
    category: 'backgrounds',
    kind: 'image',
    description: 'Deep emerald-teal horizon landscape with soft glowing studio light rings for Bengali & English explainers.',
    tags: ['background', 'emerald', 'landscape', 'studio', 'modern', '16:9'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="bgEh" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#051D17"/>
          <stop offset="50%" stop-color="#0C3F32"/>
          <stop offset="100%" stop-color="#166A52"/>
        </linearGradient>
        <radialGradient id="glowEh" cx="75%" cy="30%" r="48%">
          <stop offset="0%" stop-color="#6EE7B7" stop-opacity="0.72"/>
          <stop offset="45%" stop-color="#10B981" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#051D17" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#bgEh)"/>
      <rect width="1280" height="720" fill="url(#glowEh)"/>
      <circle cx="960" cy="220" r="140" fill="none" stroke="#6EE7B7" stroke-opacity="0.28" stroke-width="2"/>
      <circle cx="960" cy="220" r="220" fill="none" stroke="#34D399" stroke-opacity="0.16" stroke-width="1.5"/>
      <path d="M0 545 Q310 430 640 505 T1280 465 L1280 720 L0 720 Z" fill="#041511" opacity="0.88"/>
      <path d="M0 610 Q420 530 850 585 T1280 555 L1280 720 L0 720 Z" fill="#020B09" opacity="0.95"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_bg_islamic_arch_gold',
    name: 'Islamic Geometric Arch & Crescent Backdrop',
    category: 'backgrounds',
    kind: 'image',
    description: 'Warm midnight-emerald and brushed gold geometric arch backdrop suited for Islamic reminders, Quranic reflections, and Ramadan videos.',
    tags: ['islamic', 'arch', 'gold', 'ramadan', 'crescent', 'background', 'spiritual'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="bgIsl" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#061A17"/>
          <stop offset="55%" stop-color="#0C2E27"/>
          <stop offset="100%" stop-color="#04120F"/>
        </linearGradient>
        <radialGradient id="goldAura" cx="50%" cy="28%" r="48%">
          <stop offset="0%" stop-color="#FDE68A" stop-opacity="0.42"/>
          <stop offset="50%" stop-color="#D97706" stop-opacity="0.14"/>
          <stop offset="100%" stop-color="#061A17" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#bgIsl)"/>
      <rect width="1280" height="720" fill="url(#goldAura)"/>
      <path d="M220 720 L220 330 Q220 140 640 72 Q1060 140 1060 330 L1060 720" fill="none" stroke="#F59E0B" stroke-opacity="0.45" stroke-width="3"/>
      <path d="M250 720 L250 340 Q250 170 640 106 Q1030 170 1030 340 L1030 720" fill="none" stroke="#FDE68A" stroke-opacity="0.25" stroke-width="1.5"/>
      <g transform="translate(640 165)" fill="#FCD34D" opacity="0.85">
        <path d="M-12 -36 A38 38 0 1 0 32 14 A30 30 0 1 1 -12 -36 Z"/>
        <polygon points="24,-24 27,-16 36,-16 29,-11 31,-3 24,-8 17,-3 19,-11 12,-16 21,-16"/>
      </g>
      <g stroke="#FBBF24" stroke-opacity="0.18" fill="none" stroke-width="1.2">
        <polygon points="120,160 155,195 120,230 85,195"/>
        <polygon points="1160,160 1195,195 1160,230 1125,195"/>
        <rect x="44" y="44" width="1192" height="632" rx="18"/>
      </g>
    </svg>`
  },
  {
    libraryAssetId: 'lib_bg_midnight_tech_grid',
    name: 'Midnight Cobalt Tech Grid',
    category: 'backgrounds',
    kind: 'image',
    description: 'Clean dark-indigo engineering grid with luminous cyan accent beams for software, AI, and tutorial videos.',
    tags: ['tech', 'ai', 'grid', 'indigo', 'cyan', 'tutorial', 'background'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="bgTech" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#091024"/>
          <stop offset="55%" stop-color="#111C3D"/>
          <stop offset="100%" stop-color="#0A142E"/>
        </linearGradient>
        <radialGradient id="cyanGlow" cx="25%" cy="35%" r="50%">
          <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.38"/>
          <stop offset="100%" stop-color="#091024" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#bgTech)"/>
      <rect width="1280" height="720" fill="url(#cyanGlow)"/>
      <g stroke="#38BDF8" stroke-opacity="0.14" stroke-width="1">
        <line x1="0" y1="120" x2="1280" y2="120"/><line x1="0" y1="240" x2="1280" y2="240"/>
        <line x1="0" y1="360" x2="1280" y2="360"/><line x1="0" y1="480" x2="1280" y2="480"/>
        <line x1="0" y1="600" x2="1280" y2="600"/>
        <line x1="213" y1="0" x2="213" y2="720"/><line x1="426" y1="0" x2="426" y2="720"/>
        <line x1="640" y1="0" x2="640" y2="720"/><line x1="853" y1="0" x2="853" y2="720"/>
        <line x1="1066" y1="0" x2="1066" y2="720"/>
      </g>
      <circle cx="880" cy="360" r="190" fill="none" stroke="#60A5FA" stroke-opacity="0.22" stroke-width="2" stroke-dasharray="10 10"/>
    </svg>`
  },
  // 2. Gradients & Textures
  {
    libraryAssetId: 'lib_grad_warm_amber_story',
    name: 'Warm Amber Documentary Gradient',
    category: 'gradients-textures',
    kind: 'image',
    description: 'Rich espresso-to-amber storytelling gradient with subtle diagonal light streaks.',
    tags: ['gradient', 'warm', 'amber', 'documentary', 'storytelling', 'texture'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="warmG" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#1E110A"/>
          <stop offset="50%" stop-color="#451F0E"/>
          <stop offset="100%" stop-color="#78350F"/>
        </linearGradient>
        <radialGradient id="warmSun" cx="80%" cy="22%" r="55%">
          <stop offset="0%" stop-color="#FDE68A" stop-opacity="0.48"/>
          <stop offset="100%" stop-color="#451F0E" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#warmG)"/>
      <rect width="1280" height="720" fill="url(#warmSun)"/>
      <polygon points="0,720 420,0 520,0 100,720" fill="#FDE68A" opacity="0.05"/>
      <polygon points="620,720 1040,0 1110,0 690,720" fill="#FBBF24" opacity="0.05"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_grad_minimal_slate',
    name: 'Minimal Slate Executive Mesh',
    category: 'gradients-textures',
    kind: 'image',
    description: 'Neutral charcoal-slate studio gradient with soft radial spotlight for crisp typography.',
    tags: ['gradient', 'minimal', 'slate', 'executive', 'clean'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <radialGradient id="slateR" cx="50%" cy="42%" r="68%">
          <stop offset="0%" stop-color="#273244"/>
          <stop offset="65%" stop-color="#131924"/>
          <stop offset="100%" stop-color="#090D14"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#slateR)"/>
      <rect x="36" y="36" width="1208" height="648" rx="22" fill="none" stroke="#94A3B8" stroke-opacity="0.16" stroke-width="1.5"/>
    </svg>`
  },
  // 3. Motion Graphics
  {
    libraryAssetId: 'lib_mg_audio_waveform_ring',
    name: 'Audio Waveform Studio Ring',
    category: 'motion-graphics',
    kind: 'svg',
    description: 'Luminous emerald concentric waveform graphic ideal for podcast, voice-over, and explainer scenes.',
    tags: ['motion-graphic', 'waveform', 'audio', 'ring', 'voice'],
    width: 600,
    height: 600,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'overlay',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
      <circle cx="300" cy="300" r="230" fill="none" stroke="#34D399" stroke-opacity="0.22" stroke-width="3"/>
      <circle cx="300" cy="300" r="185" fill="none" stroke="#10B981" stroke-opacity="0.45" stroke-width="4" stroke-dasharray="18 12"/>
      <circle cx="300" cy="300" r="140" fill="#064E3B" fill-opacity="0.35" stroke="#6EE7B7" stroke-width="2.5"/>
      <g fill="#6EE7B7">
        <rect x="214" y="274" width="14" height="52" rx="7"/>
        <rect x="242" y="242" width="14" height="116" rx="7"/>
        <rect x="270" y="218" width="14" height="164" rx="7"/>
        <rect x="298" y="236" width="14" height="128" rx="7"/>
        <rect x="326" y="206" width="14" height="188" rx="7"/>
        <rect x="354" y="252" width="14" height="96" rx="7"/>
        <rect x="382" y="276" width="14" height="48" rx="7"/>
      </g>
    </svg>`
  },
  {
    libraryAssetId: 'lib_mg_hud_corner_frame',
    name: 'Studio Telemetry Corner Frame',
    category: 'motion-graphics',
    kind: 'svg',
    description: 'Precision broadcast viewfinder corner brackets overlay for modern documentary and tech scenes.',
    tags: ['motion-graphic', 'hud', 'frame', 'broadcast', 'overlay'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'frame',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <g fill="none" stroke="#42D9A0" stroke-width="4" stroke-linecap="round" opacity="0.72">
        <path d="M56 126 L56 56 L126 56"/>
        <path d="M1154 56 L1224 56 L1224 126"/>
        <path d="M56 594 L56 664 L126 664"/>
        <path d="M1154 664 L1224 664 L1224 594"/>
      </g>
      <circle cx="94" cy="94" r="6" fill="#42D9A0" opacity="0.8"/>
      <line x1="114" y1="94" x2="210" y2="94" stroke="#42D9A0" stroke-opacity="0.35" stroke-width="2"/>
    </svg>`
  },
  // 4. Editable Title Templates
  {
    libraryAssetId: 'lib_title_accent_plate',
    name: 'Editorial Headline Accent Plate',
    category: 'title-templates',
    kind: 'svg',
    description: 'Glassmorphic dark headline card with luminous emerald accent bar for crisp Bengali & English titles.',
    tags: ['title', 'template', 'headline', 'card', 'editorial'],
    width: 960,
    height: 220,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'title',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="220" viewBox="0 0 960 220">
      <rect x="8" y="8" width="944" height="204" rx="20" fill="#061612" fill-opacity="0.84" stroke="#2ED39A" stroke-opacity="0.55" stroke-width="2"/>
      <rect x="34" y="38" width="10" height="144" rx="5" fill="#2ED39A"/>
      <rect x="64" y="54" width="210" height="10" rx="5" fill="#6EE7B7" fill-opacity="0.45"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_title_gold_verse_frame',
    name: 'Gold Quote & Verse Frame',
    category: 'title-templates',
    kind: 'svg',
    description: 'Ornate gold-accented quote frame designed for highlighting Quranic verses, Hadith, or key takeaways.',
    tags: ['title', 'quote', 'verse', 'islamic', 'gold', 'frame'],
    width: 960,
    height: 300,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'title',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="300" viewBox="0 0 960 300">
      <rect x="14" y="14" width="932" height="272" rx="22" fill="#071915" fill-opacity="0.86" stroke="#F59E0B" stroke-opacity="0.7" stroke-width="2.5"/>
      <rect x="26" y="26" width="908" height="248" rx="16" fill="none" stroke="#FDE68A" stroke-opacity="0.3" stroke-width="1.2"/>
      <line x1="360" y1="54" x2="600" y2="54" stroke="#FBBF24" stroke-width="3" stroke-linecap="round"/>
      <circle cx="480" cy="54" r="6" fill="#FDE68A"/>
      <line x1="360" y1="246" x2="600" y2="246" stroke="#FBBF24" stroke-width="3" stroke-linecap="round"/>
    </svg>`
  },
  // 5. Lower-Third Templates
  {
    libraryAssetId: 'lib_lt_emerald_speaker',
    name: 'Broadcast Emerald Lower-Third Bar',
    category: 'lower-thirds',
    kind: 'svg',
    description: 'Clean broadcast lower-third nameplate bar with accent pillar for speaker name and topic label.',
    tags: ['lower-third', 'broadcast', 'speaker', 'nameplate', 'news'],
    width: 680,
    height: 112,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'lower-third',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="112" viewBox="0 0 680 112">
      <defs>
        <linearGradient id="ltGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#06211A" stop-opacity="0.95"/>
          <stop offset="100%" stop-color="#0B3B2E" stop-opacity="0.78"/>
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="680" height="112" rx="14" fill="url(#ltGrad)" stroke="#2ED39A" stroke-opacity="0.55" stroke-width="1.5"/>
      <rect x="0" y="0" width="14" height="112" rx="6" fill="#2ED39A"/>
      <line x1="34" y1="66" x2="630" y2="66" stroke="#6EE7B7" stroke-opacity="0.25" stroke-width="1"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_lt_gold_chapter',
    name: 'Gold Chapter Marker Lower-Third',
    category: 'lower-thirds',
    kind: 'svg',
    description: 'Warm amber/gold lower-third ribbon for chapter titles and documentary section callouts.',
    tags: ['lower-third', 'chapter', 'gold', 'documentary'],
    width: 640,
    height: 98,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'lower-third',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="98" viewBox="0 0 640 98">
      <rect x="0" y="0" width="640" height="98" rx="12" fill="#18120B" fill-opacity="0.9" stroke="#F59E0B" stroke-opacity="0.6" stroke-width="1.5"/>
      <polygon points="0,0 24,0 12,98 0,98" fill="#F59E0B"/>
    </svg>`
  },
  // 6. Icons & Visual Indicators
  {
    libraryAssetId: 'lib_icon_verified_badge',
    name: 'Verified Emerald Seal Indicator',
    category: 'icons-indicators',
    kind: 'svg',
    description: 'Crisp emerald verified check icon badge for key facts, checkpoints, and highlights.',
    tags: ['icon', 'badge', 'check', 'verified', 'indicator'],
    width: 160,
    height: 160,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'icon',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
      <circle cx="80" cy="80" r="68" fill="#064E3B" stroke="#34D399" stroke-width="6"/>
      <path d="M50 82 L71 103 L112 58" fill="none" stroke="#ECFDF5" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_icon_mic_broadcast',
    name: 'Studio Microphone Badge',
    category: 'icons-indicators',
    kind: 'svg',
    description: 'VoiceLab broadcast microphone indicator badge for narration and podcast segments.',
    tags: ['icon', 'microphone', 'voice', 'podcast', 'indicator'],
    width: 160,
    height: 160,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'icon',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
      <circle cx="80" cy="80" r="68" fill="#0B2E25" stroke="#42D9A0" stroke-width="5"/>
      <rect x="64" y="40" width="32" height="52" rx="16" fill="#42D9A0"/>
      <path d="M48 76 A32 32 0 0 0 112 76" fill="none" stroke="#ECFDF5" stroke-width="6" stroke-linecap="round"/>
      <line x1="80" y1="108" x2="80" y2="124" stroke="#ECFDF5" stroke-width="6" stroke-linecap="round"/>
      <line x1="62" y1="124" x2="98" y2="124" stroke="#ECFDF5" stroke-width="6" stroke-linecap="round"/>
    </svg>`
  },
  // 7. Decorative Elements
  {
    libraryAssetId: 'lib_dec_golden_divider',
    name: 'Ornamental Gold Geometric Divider',
    category: 'decorative-elements',
    kind: 'svg',
    description: 'Centered diamond-and-line gold divider for separating headings and narration captions.',
    tags: ['decorative', 'divider', 'gold', 'ornament', 'separator'],
    width: 600,
    height: 48,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'overlay',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="48" viewBox="0 0 600 48">
      <line x1="20" y1="24" x2="265" y2="24" stroke="#F59E0B" stroke-opacity="0.7" stroke-width="2"/>
      <polygon points="300,8 316,24 300,40 284,24" fill="#FCD34D"/>
      <line x1="335" y1="24" x2="580" y2="24" stroke="#F59E0B" stroke-opacity="0.7" stroke-width="2"/>
    </svg>`
  },
  // 8. Transition Overlays
  {
    libraryAssetId: 'lib_trans_light_sweep',
    name: 'Emerald-Gold Diagonal Light Sweep Overlay',
    category: 'transition-overlays',
    kind: 'svg',
    description: 'Soft translucent diagonal light sweep overlay for smooth visual scene transitions.',
    tags: ['transition', 'overlay', 'light-sweep', 'glow', 'cinematic'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'overlay',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="sweep" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#34D399" stop-opacity="0"/>
          <stop offset="50%" stop-color="#A7F3D0" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#FDE68A" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <polygon points="280,0 760,0 520,720 40,720" fill="url(#sweep)"/>
    </svg>`
  },
  // 9. Scene Composition Templates & Typography Styles
  {
    libraryAssetId: 'lib_scene_bengali_documentary',
    name: 'Bengali Documentary Split-Focus Template',
    category: 'scene-templates',
    kind: 'image',
    description: 'Balanced 16:9 composition canvas with left text safe-zone and right glowing visual showcase frame.',
    tags: ['scene-template', 'bengali', 'documentary', 'split', 'layout'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    typographyPreset: {
      fontFamily: 'Noto Sans Bengali',
      titleColor: '#F8FAFC',
      subtitleColor: '#A7F3D0',
      accentColor: '#34D399',
      backgroundTint: '#071F19'
    },
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="docBg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#071B16"/>
          <stop offset="100%" stop-color="#11382D"/>
        </linearGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#docBg)"/>
      <rect x="64" y="96" width="600" height="528" rx="22" fill="#04110E" fill-opacity="0.58" stroke="#2ED39A" stroke-opacity="0.32" stroke-width="1.5"/>
      <rect x="708" y="96" width="508" height="528" rx="22" fill="#0A2920" fill-opacity="0.52" stroke="#6EE7B7" stroke-opacity="0.28" stroke-width="1.5"/>
      <circle cx="962" cy="360" r="135" fill="none" stroke="#34D399" stroke-opacity="0.3" stroke-width="2"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_typo_islamic_gold',
    name: 'Islamic Gold & Emerald Typography Theme',
    category: 'typography-styles',
    kind: 'svg',
    description: 'High-contrast Noto Sans Bengali typography theme pairing warm ivory headlines with brushed gold accents.',
    tags: ['typography', 'style', 'islamic', 'gold', 'bengali'],
    width: 800,
    height: 200,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'title',
    typographyPreset: {
      fontFamily: 'Noto Sans Bengali',
      titleColor: '#FEF3C7',
      subtitleColor: '#FCD34D',
      accentColor: '#F59E0B',
      backgroundTint: '#061A17'
    },
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200" viewBox="0 0 800 200">
      <rect x="0" y="0" width="800" height="200" rx="18" fill="#061A17" stroke="#F59E0B" stroke-opacity="0.65" stroke-width="2"/>
      <rect x="36" y="42" width="180" height="14" rx="7" fill="#F59E0B"/>
      <rect x="36" y="76" width="620" height="28" rx="8" fill="#FEF3C7" fill-opacity="0.9"/>
      <rect x="36" y="122" width="440" height="18" rx="6" fill="#FCD34D" fill-opacity="0.72"/>
    </svg>`
  },
  // 10. Intro & Outro Templates
  {
    libraryAssetId: 'lib_intro_cinematic_opener',
    name: 'Cinematic Studio Intro Backdrop',
    category: 'intro-outro',
    kind: 'image',
    description: 'Centered spotlight intro stage with luminous accent rings designed for opening hooks.',
    tags: ['intro', 'opener', 'cinematic', 'template', 'hook'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <radialGradient id="introSpot" cx="50%" cy="46%" r="55%">
          <stop offset="0%" stop-color="#134E3E"/>
          <stop offset="55%" stop-color="#082019"/>
          <stop offset="100%" stop-color="#030C0A"/>
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#introSpot)"/>
      <circle cx="640" cy="360" r="240" fill="none" stroke="#34D399" stroke-opacity="0.22" stroke-width="2"/>
      <circle cx="640" cy="360" r="320" fill="none" stroke="#10B981" stroke-opacity="0.12" stroke-width="1.5"/>
      <line x1="220" y1="620" x2="1060" y2="620" stroke="#34D399" stroke-opacity="0.4" stroke-width="2"/>
    </svg>`
  },
  {
    libraryAssetId: 'lib_outro_cta_stage',
    name: 'End-Screen CTA Outro Stage',
    category: 'intro-outro',
    kind: 'image',
    description: 'Clean closing frame with centered CTA card zone and ambient emerald vignette.',
    tags: ['outro', 'cta', 'end-screen', 'subscribe', 'closing'],
    width: 1280,
    height: 720,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    isSharedLibrary: true,
    deletableByAgent: false,
    recommendedLayerRole: 'background',
    svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs>
        <linearGradient id="outroBg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#041511"/>
          <stop offset="50%" stop-color="#0C352A"/>
          <stop offset="100%" stop-color="#051713"/>
        </linearGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#outroBg)"/>
      <rect x="200" y="135" width="880" height="450" rx="28" fill="#04120F" fill-opacity="0.72" stroke="#34D399" stroke-opacity="0.5" stroke-width="2"/>
      <rect x="440" y="485" width="400" height="58" rx="29" fill="#10B981" fill-opacity="0.24" stroke="#34D399" stroke-width="2"/>
    </svg>`
  }
];

export function listSharedLibraryAssets(filters?: {
  category?: string;
  query?: string;
  tag?: string;
}): SharedLibraryAsset[] {
  let list = [...SHARED_STARTER_ASSET_LIBRARY];
  if (filters?.category && filters.category !== 'all') {
    const c = filters.category.toLowerCase();
    list = list.filter((a) => a.category === c);
  }
  if (filters?.tag && filters.tag.trim()) {
    const t = filters.tag.trim().toLowerCase();
    list = list.filter((a) => a.tags.some((tg) => tg.toLowerCase().includes(t)));
  }
  if (filters?.query && filters.query.trim()) {
    const q = filters.query.trim().toLowerCase();
    list = list.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.category.toLowerCase().includes(q) ||
        a.tags.some((tg) => tg.toLowerCase().includes(q))
    );
  }
  return list;
}

export function getSharedLibraryAsset(libraryAssetId: string): SharedLibraryAsset | null {
  return SHARED_STARTER_ASSET_LIBRARY.find((a) => a.libraryAssetId === libraryAssetId) || null;
}

/**
 * Duplicates a shared library asset into project-specific isolated storage (rasterizing SVG to crisp PNG
 * via @resvg/resvg-js when kind === 'image' so both Browser Preview and FFmpeg MP4 export render identically!)
 * without ever modifying the shared original. Optionally attaches it directly to a target scene.
 */
export async function materializeSharedAssetIntoProject(params: {
  actor: CallerActorContext;
  projectId: string;
  libraryAssetId: string;
  targetSceneId?: string;
  attachToSceneId?: string;
  asBackground?: boolean;
  layerRole?: 'background' | 'overlay' | 'graphic';
  rasterizePng?: boolean;
}): Promise<{
  libraryAsset: SharedLibraryAsset;
  projectAsset: ProductionAssetRef;
  asset: ProductionAssetRef;
  attachedSceneId: string | null;
  attachedLayerId: string | null;
  project: import('../../types/productionStudio.ts').ProductionProject;
}> {
  const libAsset = getSharedLibraryAsset(params.libraryAssetId);
  if (!libAsset) {
    throw new Error(`Shared library asset "${params.libraryAssetId}" not found.`);
  }

  let fileBuffer: Buffer;
  let mimeType: string;
  let fileName: string;

  const shouldRasterize = params.rasterizePng !== false && libAsset.kind === 'image';
  if (shouldRasterize) {
    const { Resvg } = await import('@resvg/resvg-js');
    const resvg = new Resvg(libAsset.svgMarkup, {
      fitTo: { mode: 'width', value: libAsset.width }
    });
    fileBuffer = Buffer.from(resvg.render().asPng());
    mimeType = 'image/png';
    fileName = `${libAsset.libraryAssetId}.png`;
  } else {
    fileBuffer = Buffer.from(libAsset.svgMarkup, 'utf8');
    mimeType = 'image/svg+xml';
    fileName = `${libAsset.libraryAssetId}.svg`;
  }

  const saved = await saveProjectAssetForActor(params.actor, params.projectId, {
    buffer: fileBuffer,
    originalName: fileName,
    mimeType,
    sourceOrigin: 'uploaded',
    voicelabVoiceName: `${libAsset.license} · ${libAsset.category}`
  });

  let updatedProject = saved.project;
  let attachedSceneId: string | null = null;
  let attachedLayerId: string | null = null;
  const resolvedSceneId = params.targetSceneId || params.attachToSceneId;

  if (resolvedSceneId) {
    const project = getProductionProjectForActor(params.actor, params.projectId);
    const sceneIdx = project.scenes.findIndex((s) => s.sceneId === resolvedSceneId);
    if (sceneIdx >= 0) {
      const targetScene = project.scenes[sceneIdx];
      const useBg =
        params.asBackground === true ||
        params.layerRole === 'background' ||
        (params.asBackground !== false &&
          params.layerRole !== 'overlay' &&
          params.layerRole !== 'graphic' &&
          libAsset.recommendedLayerRole === 'background');
      const newLayer: ProductionLayer = {
        layerId: `lyr_lib_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        type: 'image',
        name: libAsset.name,
        x: useBg ? 0 : libAsset.recommendedLayerRole === 'lower-third' ? 40 : 160,
        y: useBg ? 0 : libAsset.recommendedLayerRole === 'lower-third' ? 560 : 120,
        width: useBg ? project.renderConfig.width : Math.min(libAsset.width, project.renderConfig.width - 80),
        height: useBg ? project.renderConfig.height : Math.min(libAsset.height, project.renderConfig.height - 80),
        rotationDeg: 0,
        opacity: useBg ? 0.94 : 0.96,
        zIndex: useBg ? 0 : 12,
        visible: true,
        locked: false,
        startMs: 0,
        endMs: targetScene.durationMs,
        props: {
          assetId: saved.asset.assetId,
          objectFit: useBg ? 'cover' : 'contain',
          sourceLibraryAssetId: libAsset.libraryAssetId,
          license: libAsset.license
        },
        keyframes: []
      };

      const nextScenes = project.scenes.map((sc, idx) => {
        if (idx !== sceneIdx) return sc;
        const filteredLayers = useBg
          ? sc.layers.filter((l) => !(l.type === 'image' && l.zIndex === 0))
          : sc.layers;
        return {
          ...sc,
          layers: useBg ? [newLayer, ...filteredLayers] : [...filteredLayers, newLayer]
        };
      });

      updatedProject = await updateProductionProject(params.actor, params.projectId, {
        scenes: nextScenes,
        createVersionSnapshot: true,
        versionMessage: `Added Asset Library "${libAsset.name}" to ${targetScene.title}`,
        versionCategory: 'ai-revision'
      });
      attachedSceneId = targetScene.sceneId;
      attachedLayerId = newLayer.layerId;
    }
  }

  return {
    libraryAsset: libAsset,
    projectAsset: saved.asset,
    asset: saved.asset,
    attachedSceneId,
    attachedLayerId,
    project: updatedProject
  };
}
