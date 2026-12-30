import fs from 'node:fs';
import path from 'node:path';

const OUT = 'D:/YandexDisk/deepseek-harness/default-workspace/dplane/assets/sketches/banners';
const CLEF = 'M13 11V7.5l2.2-2.21c.8-.79.95-2.05.39-3.03A2.47 2.47 0 0 0 13.45 1c-.21 0-.45.03-.64.09C11.73 1.38 11 2.38 11 3.5v3.24L7.86 9.91a5.95 5.95 0 0 0-1.25 6.43c.77 1.9 2.45 3.21 4.39 3.55v.61c0 .26-.23.5-.5.5H9v2h1.5c1.35 0 2.5-1.11 2.5-2.5V20c2.03 0 4.16-1.92 4.16-4.75c0-2.3-1.92-4.25-4.16-4.25m0-7.5c0-.23.11-.41.32-.47c.22-.06.45.03.56.23a.5.5 0 0 1-.08.61l-.8.86zm-2 8c-.97.64-1.7 1.74-1.96 2.76l1.96.52v3.05a3.86 3.86 0 0 1-2.57-2.26c-.59-1.46-.27-3.12.83-4.24L11 9.5zm2 6.5v-5.06c1.17 0 2.18 1.1 2.18 2.31C15.18 17 13.91 18 13 18';

const BASE_DEFS = `    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0a1020"/>
      <stop offset="0.55" stop-color="#0d1830"/>
      <stop offset="1" stop-color="#122140"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0" stop-color="#5b8cff"/>
      <stop offset="1" stop-color="#2fc9b4"/>
    </linearGradient>
    <linearGradient id="amber" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffd27a"/>
      <stop offset="1" stop-color="#ff9a3c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#5b8cff" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#5b8cff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="aglow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#ffb454" stop-opacity="0.34"/>
      <stop offset="1" stop-color="#ffb454" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="paper" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fbfdff"/>
      <stop offset="1" stop-color="#e9effb"/>
    </linearGradient>
    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="#ffffff" stroke-opacity="0.035"/>
    </pattern>
    <linearGradient id="ibg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0a1020"/>
      <stop offset="1" stop-color="#13233f"/>
    </linearGradient>
    <linearGradient id="icleft" gradientUnits="userSpaceOnUse" x1="6.3" y1="20" x2="17.2" y2="1">
      <stop offset="0" stop-color="#5b8cff"/>
      <stop offset="1" stop-color="#2fc9b4"/>
    </linearGradient>
    <linearGradient id="iplay" gradientUnits="userSpaceOnUse" x1="286" y1="460" x2="426" y2="320">
      <stop offset="0" stop-color="#ffd27a"/>
      <stop offset="1" stop-color="#ff9a3c"/>
    </linearGradient>`;

const ICON = `  <!-- icon -->
  <g transform="translate(72 88) scale(0.29)">
    <rect width="512" height="512" rx="112" fill="url(#ibg)"/>
    <rect x="1.5" y="1.5" width="509" height="509" rx="110.5" fill="none" stroke="#ffffff" stroke-opacity="0.09" stroke-width="3"/>
    <path d="M134 62 H338 L396 120 V432 A18 18 0 0 1 378 450 H134 A18 18 0 0 1 116 432 V80 A18 18 0 0 1 134 62 Z" fill="url(#paper)"/>
    <path d="M338 62 V100 A20 20 0 0 0 358 120 H396 Z" fill="#d3ddf2"/>
    <g transform="translate(73.9 85.21) scale(13.79)" fill="url(#icleft)">
      <path d="${CLEF}"/>
    </g>
    <circle cx="356" cy="390" r="70" fill="url(#iplay)" stroke="#0a1020" stroke-width="10.5"/>
    <g transform="translate(357.4 390)">
      <path d="M-22.4 -32.2 L40.6 0 L-22.4 32.2 Z" fill="#ffffff" stroke="#ffffff" stroke-width="8.4" stroke-linejoin="round"/>
    </g>
  </g>`;

const LEFT = `  <!-- wordmark -->
  <g font-family="ui-sans-serif, -apple-system, 'Segoe UI', sans-serif">
    <text x="248" y="158" font-size="74" font-weight="700" fill="#f4f8ff" letter-spacing="-1.5">dplane</text>
    <text x="250" y="196" font-size="20" fill="#9fb4d8">Roadmap &amp; orchestration for DeepSeek Harness</text>
    <text x="250" y="228" font-size="18" fill="#6f86ad">plan <tspan fill="#5b8cff">→</tspan> features <tspan fill="#ffb454">→</tspan> sessions</text>
  </g>

  <!-- chips -->
  <g font-family="ui-sans-serif, -apple-system, 'Segoe UI', sans-serif" font-size="12.5">
    <rect x="248" y="256" width="92" height="26" rx="13" fill="#12294a" stroke="#2a4468"/>
    <text x="294" y="273" fill="#a9c1e6" text-anchor="middle">DSH 0.4.x</text>
    <rect x="348" y="256" width="186" height="26" rx="13" fill="#0f1d33" stroke="#22345a"/>
    <text x="441" y="273" fill="#8299bd" text-anchor="middle">/dplan new · next · auto</text>
  </g>`;

const FONT = `font-family="ui-sans-serif, -apple-system, 'Segoe UI', sans-serif"`;

// ---------- A · Stages ----------
const STAGES = `  <!-- workflow: stages of the roadmap with the next feature highlighted -->
  <g ${FONT}>
    <g>
      <rect x="724" y="140" width="132" height="48" rx="24" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <text x="790" y="170" font-size="15" fill="#9ff0d6" text-anchor="middle">STAGE I</text>
    </g>
    <path d="M860 164 h26 m-8 -6 l8 6 l-8 6" fill="none" stroke="#3f5d8c" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <g>
      <rect x="890" y="140" width="132" height="48" rx="24" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M902 157 L914 164 L902 171 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="970" y="170" font-size="15" fill="#ffe0b3" text-anchor="middle">STAGE II</text>
    </g>
    <path d="M1026 164 h26 m-8 -6 l8 6 l-8 6" fill="none" stroke="#3f5d8c" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <g>
      <rect x="1056" y="140" width="132" height="48" rx="24" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <text x="1122" y="170" font-size="15" fill="#8fa3c4" text-anchor="middle">STAGE III</text>
    </g>

    <!-- step markers -->
    <g font-size="11.5">
      <rect x="852" y="104" width="44" height="22" rx="11" fill="#2a2113" stroke="#a86f2a"/>
      <text x="874" y="119" fill="#ffca7a" text-anchor="middle">next</text>
      <rect x="1018" y="104" width="44" height="22" rx="11" fill="#0e1a30" stroke="#22345a"/>
      <text x="1040" y="119" fill="#7f92b8" text-anchor="middle">auto</text>
    </g>

    <!-- feature progress inside every stage -->
    <g>
      <rect x="737" y="200" width="30" height="8" rx="4" fill="#2fc9b4"/>
      <rect x="775" y="200" width="30" height="8" rx="4" fill="#2fc9b4"/>
      <rect x="813" y="200" width="30" height="8" rx="4" fill="#2fc9b4"/>
      <rect x="903" y="200" width="30" height="8" rx="4" fill="#2fc9b4"/>
      <rect x="941" y="200" width="30" height="8" rx="4" fill="#ffb454"/>
      <rect x="979" y="200" width="30" height="8" rx="4" fill="#263f66"/>
      <rect x="1088" y="200" width="30" height="8" rx="4" fill="#263f66"/>
      <rect x="1126" y="200" width="30" height="8" rx="4" fill="#263f66"/>
    </g>
    <g font-size="11.5" fill="#6f86ad" text-anchor="middle">
      <text x="790" y="228">3 / 3 · done</text>
      <text x="956" y="228" fill="#ffca7a">1 / 3 · next</text>
      <text x="1122" y="228">0 / 2 · queued</text>
    </g>

    <!-- active feature is launched in its own dspec session -->
    <path d="M1016 190 V248" fill="none" stroke="#a86f2a" stroke-width="1.5" stroke-dasharray="3 4"/>
    <g>
      <rect x="918" y="250" width="184" height="36" rx="18" fill="#1c2438" stroke="#a86f2a" stroke-width="1.5"/>
      <path d="M944 261 L955 268 L944 275 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="1020" y="273" font-size="13.5" fill="#ffd9a0" text-anchor="middle">SESSION · dspec</text>
    </g>
  </g>`;

// ---------- B · Feature queue ----------
const QUEUE = `  <!-- workflow: feature queue, the next one starts a dspec session -->
  <g ${FONT}>
    <text x="724" y="86" font-size="11.5" fill="#5f7396" letter-spacing="1.2">FEATURE QUEUE</text>

    <g>
      <rect x="724" y="104" width="246" height="42" rx="21" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <path d="M744 125 l6 7 l11 -13" fill="none" stroke="#9ff0d6" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="772" y="130" font-size="14" fill="#cfe9e2">Feature 01</text>
      <text x="956" y="130" font-size="11.5" fill="#7fd9c2" text-anchor="end">done</text>
    </g>
    <g>
      <rect x="724" y="158" width="246" height="42" rx="21" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M742 168 L753 179 L742 190 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="772" y="184" font-size="14" fill="#ffe0b3">Feature 02</text>
      <text x="956" y="184" font-size="11.5" fill="#ffca7a" text-anchor="end">next</text>
    </g>
    <g>
      <rect x="724" y="212" width="246" height="42" rx="21" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <circle cx="750" cy="233" r="6" fill="none" stroke="#3a557f" stroke-width="2.4"/>
      <text x="772" y="238" font-size="14" fill="#8fa3c4">Feature 03</text>
      <text x="956" y="238" font-size="11.5" fill="#6f86ad" text-anchor="end">queued</text>
    </g>

    <!-- launch: next feature -> own session -->
    <g>
      <rect x="982" y="122" width="44" height="22" rx="11" fill="#2a2113" stroke="#a86f2a"/>
      <text x="1004" y="137" font-size="11.5" fill="#ffca7a" text-anchor="middle">next</text>
      <path d="M972 179 H1030" fill="none" stroke="#ffb454" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="1 7"/>
      <path d="M1024 173 l8 6 l-8 6" fill="none" stroke="#ffb454" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    </g>

    <g>
      <rect x="1036" y="116" width="176" height="126" rx="18" fill="#0e1c34" stroke="#2f4d7e" stroke-width="1.5"/>
      <circle cx="1064" cy="150" r="13" fill="url(#amber)"/>
      <path d="M1059 143 L1072 150 L1059 157 Z" fill="#ffffff"/>
      <text x="1086" y="156" font-size="14" fill="#ffe0b3">SESSION</text>
      <path d="M1054 174 H1194" stroke="#22345a" stroke-width="1"/>
      <text x="1064" y="204" font-size="19" font-weight="700" fill="#cfe0ff" letter-spacing="-0.3">dspec</text>
      <text x="1064" y="224" font-size="11" fill="#7f92b8">own session · gates</text>
    </g>
  </g>`;

// ---------- C · Route ----------
const ROUTE = `  <!-- workflow: roadmap route with waypoints and the next play beacon -->
  <g ${FONT}>
    <circle cx="1150" cy="108" r="86" fill="url(#aglow)"/>
    <path d="M726 252 C 786 252 820 234 886 208 C 950 186 974 170 1014 156 C 1066 141 1104 124 1150 108"
          fill="none" stroke="url(#route)" stroke-width="4.5" stroke-linecap="round"/>

    <g>
      <circle cx="752" cy="251" r="10" fill="#0d1830" stroke="#5b8cff" stroke-width="3.2"/>
      <circle cx="752" cy="251" r="3.4" fill="#5b8cff"/>
    </g>
    <g>
      <circle cx="886" cy="208" r="10" fill="#0d1830" stroke="#49a8e0" stroke-width="3.2"/>
      <circle cx="886" cy="208" r="3.4" fill="#49a8e0"/>
    </g>
    <g>
      <circle cx="1014" cy="156" r="10" fill="#0d1830" stroke="#2fc9b4" stroke-width="3.2"/>
      <circle cx="1014" cy="156" r="3.4" fill="#2fc9b4"/>
    </g>

    <!-- next: amber play beacon -->
    <circle cx="1150" cy="108" r="28" fill="url(#amber)"/>
    <g transform="translate(1153 108)">
      <path d="M-9 -13 L16 0 L-9 13 Z" fill="#ffffff" stroke="#ffffff" stroke-width="3.4" stroke-linejoin="round"/>
    </g>

    <g text-anchor="middle">
      <text x="752" y="280" font-size="12.5" fill="#cfe0ff">STAGE I</text>
      <text x="752" y="298" font-size="11" fill="#5f7396">3 / 3 done</text>
      <text x="886" y="238" font-size="12.5" fill="#ffe0b3">STAGE II</text>
      <text x="886" y="256" font-size="11" fill="#ffca7a">1 / 3 · next</text>
      <text x="1014" y="192" font-size="12.5" fill="#9ff0d6">STAGE III</text>
      <text x="1014" y="210" font-size="11" fill="#5f7396">0 / 2 queued</text>
      <text x="1150" y="162" font-size="12.5" fill="#ffca7a" letter-spacing="0.6">NEXT</text>
      <text x="1150" y="180" font-size="11" fill="#6f86ad">own session</text>
    </g>
  </g>`;

// ---------- D · Orchestra of sessions ----------
const ORCHESTRA = `  <!-- workflow: one roadmap fans out into separate sessions -->
  <g ${FONT}>
    <text x="1020" y="86" font-size="11.5" fill="#5f7396" letter-spacing="1.2">SESSIONS · dspec</text>

    <path d="M852 170 C 920 170 930 122 1014 122" fill="none" stroke="#2f9c8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 170 C 920 170 930 176 1014 176" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 170 C 920 170 930 230 1014 230" fill="none" stroke="#33507e" stroke-width="2" stroke-linecap="round"/>

    <g>
      <rect x="724" y="146" width="128" height="48" rx="24" fill="#12294a" stroke="#2f4d7e" stroke-width="1.5"/>
      <text x="788" y="175" font-size="14" fill="#cfe0ff" text-anchor="middle">ROADMAP</text>
    </g>
    <text x="788" y="216" font-size="11" fill="#5f7396" text-anchor="middle">stages · features · deps</text>

    <g>
      <rect x="1020" y="102" width="180" height="40" rx="20" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <path d="M1040 115 l6 6 l10 -12" fill="none" stroke="#9ff0d6" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1064" y="127" font-size="13" fill="#9ff0d6">F-01 · dspec</text>
      <text x="1184" y="127" font-size="10.5" fill="#5f9f8e" text-anchor="end">done</text>
    </g>
    <g>
      <rect x="1020" y="156" width="180" height="40" rx="20" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M1038 166 L1049 176 L1038 186 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="1060" y="181" font-size="13" fill="#ffe0b3">F-02 · dspec</text>
      <text x="1184" y="181" font-size="10.5" fill="#ffca7a" text-anchor="end">next</text>
    </g>
    <g>
      <rect x="1020" y="210" width="180" height="40" rx="20" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <circle cx="1046" cy="230" r="5.5" fill="none" stroke="#3a557f" stroke-width="2.2"/>
      <text x="1060" y="235" font-size="13" fill="#8fa3c4">F-03 · dspec</text>
      <text x="1184" y="235" font-size="10.5" fill="#6f86ad" text-anchor="end">queued</text>
    </g>
  </g>`;

// ---------- E · Roadmap board ----------
const BOARD = `  <!-- workflow: roadmap board, three stage columns with feature cards, active column launches a session -->
  <g ${FONT}>
    <text x="724" y="84" font-size="11.5" fill="#5f7396" letter-spacing="1.2">ROADMAP BOARD</text>

    <!-- STAGE I: done -->
    <g>
      <rect x="724" y="100" width="150" height="142" rx="18" fill="#0d2230" stroke="#2a6b5e" stroke-width="1.5"/>
      <text x="740" y="125" font-size="14" fill="#9ff0d6">STAGE I</text>
      <text x="858" y="125" font-size="11" fill="#7fd9c2" text-anchor="end">2 / 2</text>
      <rect x="740" y="136" width="52" height="6" rx="3" fill="#2fc9b4"/>
      <rect x="798" y="136" width="52" height="6" rx="3" fill="#2fc9b4"/>
      <rect x="738" y="152" width="122" height="26" rx="13" fill="#0f2f2a" stroke="#2f7d6b"/>
      <path d="M750 164 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="772" y="169" font-size="11" fill="#cfe9e2">F-01 · done</text>
      <rect x="738" y="186" width="122" height="26" rx="13" fill="#0f2f2a" stroke="#2f7d6b"/>
      <path d="M750 198 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="772" y="203" font-size="11" fill="#cfe9e2">F-02 · done</text>
    </g>

    <!-- STAGE II: active -->
    <g>
      <rect x="890" y="100" width="150" height="142" rx="18" fill="#1a2238" stroke="#ffb454" stroke-width="1.5"/>
      <text x="906" y="125" font-size="14" fill="#ffe0b3">STAGE II</text>
      <text x="1024" y="125" font-size="11" fill="#ffca7a" text-anchor="end">1 / 2 · next</text>
      <rect x="906" y="136" width="52" height="6" rx="3" fill="#2fc9b4"/>
      <rect x="964" y="136" width="52" height="6" rx="3" fill="#ffb454"/>
      <rect x="904" y="152" width="122" height="26" rx="13" fill="#0f2f2a" stroke="#2f7d6b"/>
      <path d="M916 164 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="938" y="169" font-size="11" fill="#cfe9e2">F-03 · done</text>
      <rect x="904" y="186" width="122" height="26" rx="13" fill="#1c2438" stroke="#ffb454" stroke-width="1.3"/>
      <path d="M914 194 L925 199 L914 204 Z" fill="#ffb454" stroke="#ffb454" stroke-width="1.6" stroke-linejoin="round"/>
      <text x="938" y="203" font-size="11" fill="#ffe0b3">F-04 · next</text>
    </g>

    <!-- STAGE III: queued -->
    <g>
      <rect x="1056" y="100" width="150" height="142" rx="18" fill="#0d1830" stroke="#22345a" stroke-width="1.5"/>
      <text x="1072" y="125" font-size="14" fill="#8fa3c4">STAGE III</text>
      <text x="1190" y="125" font-size="11" fill="#6f86ad" text-anchor="end">0 / 2</text>
      <rect x="1072" y="136" width="52" height="6" rx="3" fill="#263f66"/>
      <rect x="1130" y="136" width="52" height="6" rx="3" fill="#263f66"/>
      <rect x="1070" y="152" width="122" height="26" rx="13" fill="#101b31" stroke="#2a3f66"/>
      <circle cx="1086" cy="165" r="4.5" fill="none" stroke="#3a557f" stroke-width="2"/>
      <text x="1102" y="169" font-size="11" fill="#8fa3c4">F-05 · queued</text>
      <rect x="1070" y="186" width="122" height="26" rx="13" fill="#101b31" stroke="#2a3f66"/>
      <circle cx="1086" cy="199" r="4.5" fill="none" stroke="#3a557f" stroke-width="2"/>
      <text x="1102" y="203" font-size="11" fill="#8fa3c4">F-06 · queued</text>
    </g>

    <!-- active feature launches its own session -->
    <path d="M965 228 V242" fill="none" stroke="#a86f2a" stroke-width="1.5" stroke-dasharray="3 4"/>
    <g>
      <rect x="873" y="244" width="184" height="36" rx="18" fill="#1c2438" stroke="#a86f2a" stroke-width="1.5"/>
      <path d="M899 255 L910 262 L899 269 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="975" y="267" font-size="13.5" fill="#ffd9a0" text-anchor="middle">SESSION · dspec</text>
    </g>
  </g>`;

// ---------- F · Stages -> feature sessions ----------
const LANES = `  <!-- workflow: each stage with its feature sessions -->
  <g ${FONT}>
    <text x="724" y="86" font-size="11.5" fill="#5f7396" letter-spacing="1.2">STAGES → FEATURE SESSIONS</text>

    <!-- STAGE I lane -->
    <g>
      <rect x="724" y="102" width="122" height="40" rx="20" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <text x="785" y="127" font-size="14" fill="#9ff0d6" text-anchor="middle">STAGE I</text>
      <path d="M850 122 h30 m-6 -4 l6 4 l-6 4" fill="none" stroke="#2f7d6b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="890" y="106" width="146" height="32" rx="16" fill="#0e2230" stroke="#2a5f5a" stroke-width="1.3"/>
      <path d="M904 121 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="926" y="127" font-size="11.5" fill="#9ff0d6">F-01 · done</text>
      <rect x="1046" y="106" width="146" height="32" rx="16" fill="#0e2230" stroke="#2a5f5a" stroke-width="1.3"/>
      <path d="M1060 121 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1082" y="127" font-size="11.5" fill="#9ff0d6">F-02 · done</text>
    </g>

    <!-- STAGE II lane -->
    <g>
      <rect x="724" y="154" width="122" height="40" rx="20" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M738 166 L750 174 L738 182 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="795" y="179" font-size="14" fill="#ffe0b3" text-anchor="middle">STAGE II</text>
      <path d="M850 174 h30 m-6 -4 l6 4 l-6 4" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="890" y="158" width="146" height="32" rx="16" fill="#0e2230" stroke="#2a5f5a" stroke-width="1.3"/>
      <path d="M904 173 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="926" y="179" font-size="11.5" fill="#9ff0d6">F-03 · done</text>
      <rect x="1046" y="158" width="146" height="32" rx="16" fill="#1c2438" stroke="#ffb454" stroke-width="1.3"/>
      <path d="M1058 166 L1069 174 L1058 182 Z" fill="#ffb454" stroke="#ffb454" stroke-width="1.8" stroke-linejoin="round"/>
      <text x="1082" y="179" font-size="11.5" fill="#ffe0b3">F-04 · next</text>
    </g>

    <!-- STAGE III lane -->
    <g>
      <rect x="724" y="206" width="122" height="40" rx="20" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <text x="785" y="231" font-size="14" fill="#8fa3c4" text-anchor="middle">STAGE III</text>
      <path d="M850 226 h30 m-6 -4 l6 4 l-6 4" fill="none" stroke="#2a3f66" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="890" y="210" width="146" height="32" rx="16" fill="#101b31" stroke="#2a3f66" stroke-width="1.3"/>
      <circle cx="910" cy="226" r="4.5" fill="none" stroke="#3a557f" stroke-width="2"/>
      <text x="926" y="231" font-size="11.5" fill="#8fa3c4">F-05 · queued</text>
      <rect x="1046" y="210" width="146" height="32" rx="16" fill="#101b31" stroke="#2a3f66" stroke-width="1.3"/>
      <circle cx="1066" cy="226" r="4.5" fill="none" stroke="#3a557f" stroke-width="2"/>
      <text x="1082" y="231" font-size="11.5" fill="#8fa3c4">F-06 · queued</text>
    </g>

    <text x="958" y="282" font-size="11.5" fill="#5f7396" text-anchor="middle">each feature runs in its own dspec session</text>
  </g>`;

// ---------- G · Orchestra with the status loop ----------
const LOOP = `  <!-- workflow: one roadmap fans out into sessions and gets statuses back from dspec -->
  <g ${FONT}>
    <text x="1024" y="86" font-size="11.5" fill="#5f7396" letter-spacing="1.2">SESSIONS · dspec</text>

    <!-- statuses come back to the roadmap -->
    <path d="M1140 250 C 1140 274 1110 280 1070 280 L 820 280 C 776 280 744 258 744 224 L 744 188"
          fill="none" stroke="#2fc9b4" stroke-opacity="0.6" stroke-width="1.6" stroke-dasharray="3 6" stroke-linecap="round"/>
    <path d="M744 176 L738 190 H750 Z" fill="#2fc9b4" fill-opacity="0.8"/>
    <text x="930" y="298" font-size="11.5" fill="#5f7396" text-anchor="middle">statuses come from dspec</text>

    <path d="M852 152 C 920 152 930 120 1024 120" fill="none" stroke="#2f9c8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 152 C 930 152 934 174 1024 174" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 152 C 920 152 930 228 1024 228" fill="none" stroke="#33507e" stroke-width="2" stroke-linecap="round"/>

    <text x="788" y="112" font-size="11" fill="#5f7396" text-anchor="middle">stages · features · deps</text>
    <g>
      <rect x="724" y="128" width="128" height="48" rx="24" fill="#12294a" stroke="#2f4d7e" stroke-width="1.5"/>
      <text x="788" y="157" font-size="14" fill="#cfe0ff" text-anchor="middle">ROADMAP</text>
    </g>

    <g>
      <rect x="1024" y="100" width="180" height="40" rx="20" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <path d="M1044 113 l6 6 l10 -12" fill="none" stroke="#9ff0d6" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1068" y="125" font-size="13" fill="#9ff0d6">F-01 · dspec</text>
      <text x="1188" y="125" font-size="10.5" fill="#5f9f8e" text-anchor="end">done</text>
    </g>
    <g>
      <rect x="1024" y="154" width="180" height="40" rx="20" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M1042 164 L1053 174 L1042 184 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="1064" y="179" font-size="13" fill="#ffe0b3">F-02 · dspec</text>
      <text x="1188" y="179" font-size="10.5" fill="#ffca7a" text-anchor="end">next</text>
    </g>
    <g>
      <rect x="1024" y="208" width="180" height="40" rx="20" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <circle cx="1050" cy="228" r="5.5" fill="none" stroke="#3a557f" stroke-width="2.2"/>
      <text x="1064" y="233" font-size="13" fill="#8fa3c4">F-03 · dspec</text>
      <text x="1188" y="233" font-size="10.5" fill="#6f86ad" text-anchor="end">queued</text>
    </g>
  </g>`;

// ---------- H · Auto mode: done -> running -> next -> queue ----------
const AUTO = `  <!-- workflow: auto mode; session list in lifecycle order: done, running, next, queue -->
  <g ${FONT}>
    <g>
      <circle cx="730" cy="86" r="4" fill="#2fc9b4"/>
      <text x="742" y="90" font-size="11.5" fill="#7fd9c2" letter-spacing="1.2">AUTO MODE</text>
    </g>
    <text x="1024" y="86" font-size="11.5" fill="#5f7396" letter-spacing="1.2">SESSIONS · dspec</text>

    <path d="M852 183 C 920 183 926 114 1024 114" fill="none" stroke="#2f9c8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 926 183 928 160 1024 160" fill="none" stroke="#5b8cff" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 920 183 926 206 1024 206" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 916 183 926 252 1016 252" fill="none" stroke="#2a3f66" stroke-width="2" stroke-linecap="round" stroke-dasharray="3 5"/>

    <g>
      <rect x="724" y="159" width="128" height="48" rx="24" fill="#12294a" stroke="#2f4d7e" stroke-width="1.5"/>
      <text x="788" y="188" font-size="14" fill="#cfe0ff" text-anchor="middle">ROADMAP</text>
    </g>
    <text x="788" y="230" font-size="11" fill="#5f7396" text-anchor="middle">stages · features · deps</text>

    <!-- done -->
    <g>
      <rect x="1024" y="96" width="180" height="36" rx="18" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <path d="M1042 113 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1068" y="119" font-size="12.5" fill="#9ff0d6">F-01 · dspec</text>
      <text x="1188" y="119" font-size="10.5" fill="#7fd9c2" text-anchor="end">done</text>
    </g>
    <!-- running -->
    <g>
      <rect x="1024" y="142" width="180" height="36" rx="18" fill="#12294a" stroke="#4c74b8" stroke-width="1.5"/>
      <path d="M1040 150 L1051 160 L1040 170 Z" fill="#5b8cff" stroke="#5b8cff" stroke-width="2" stroke-linejoin="round"/>
      <text x="1064" y="165" font-size="12.5" fill="#cfe0ff">F-02 · dspec</text>
      <text x="1188" y="165" font-size="10.5" fill="#8fb3ff" text-anchor="end">running</text>
    </g>
    <!-- next -->
    <g>
      <rect x="1024" y="188" width="180" height="36" rx="18" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M1040 196 L1051 206 L1040 216 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="1064" y="211" font-size="12.5" fill="#ffe0b3">F-03 · dspec</text>
      <text x="1188" y="211" font-size="10.5" fill="#ffca7a" text-anchor="end">next</text>
    </g>
    <!-- queue -->
    <g>
      <rect x="1024" y="234" width="180" height="36" rx="18" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <circle cx="1046" cy="252" r="5.5" fill="none" stroke="#3a557f" stroke-width="2.2"/>
      <text x="1064" y="257" font-size="12.5" fill="#8fa3c4">F-04 · dspec</text>
      <text x="1188" y="257" font-size="10.5" fill="#6f86ad" text-anchor="end">queue</text>
    </g>

    <text x="958" y="296" font-size="11.5" fill="#5f7396" text-anchor="middle">auto mode keeps running sessions and the queue moving</text>
  </g>`;

// ---------- H variants: ROADMAP raised to the first feature row, optional feedback arrow ----------
function autoBlock({ nodeTop, feedback }) {
  const topY = nodeTop ? 80 : 90;
  const dotY = nodeTop ? 76 : 86;
  const nodeY = nodeTop ? 90 : 159;
  const nodeCY = nodeY + 24;
  const nodeBottom = nodeY + 48;
  const rowsMarkup = `    <!-- done -->
    <g>
      <rect x="1024" y="96" width="180" height="36" rx="18" fill="#0f2f2a" stroke="#2f7d6b" stroke-width="1.5"/>
      <path d="M1042 113 l5 6 l9 -11" fill="none" stroke="#9ff0d6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1068" y="119" font-size="12.5" fill="#9ff0d6">F-01 · dspec</text>
      <text x="1188" y="119" font-size="10.5" fill="#7fd9c2" text-anchor="end">done</text>
    </g>
    <!-- running -->
    <g>
      <rect x="1024" y="142" width="180" height="36" rx="18" fill="#12294a" stroke="#4c74b8" stroke-width="1.5"/>
      <path d="M1040 150 L1051 160 L1040 170 Z" fill="#5b8cff" stroke="#5b8cff" stroke-width="2" stroke-linejoin="round"/>
      <text x="1064" y="165" font-size="12.5" fill="#cfe0ff">F-02 · dspec</text>
      <text x="1188" y="165" font-size="10.5" fill="#8fb3ff" text-anchor="end">running</text>
    </g>
    <!-- next -->
    <g>
      <rect x="1024" y="188" width="180" height="36" rx="18" fill="#1c2438" stroke="#ffb454" stroke-width="1.5"/>
      <path d="M1040 196 L1051 206 L1040 216 Z" fill="#ffb454" stroke="#ffb454" stroke-width="2" stroke-linejoin="round"/>
      <text x="1064" y="211" font-size="12.5" fill="#ffe0b3">F-03 · dspec</text>
      <text x="1188" y="211" font-size="10.5" fill="#ffca7a" text-anchor="end">next</text>
    </g>
    <!-- queue -->
    <g>
      <rect x="1024" y="234" width="180" height="36" rx="18" fill="#101b31" stroke="#2a3f66" stroke-width="1.5"/>
      <circle cx="1046" cy="252" r="5.5" fill="none" stroke="#3a557f" stroke-width="2.2"/>
      <text x="1064" y="257" font-size="12.5" fill="#8fa3c4">F-04 · dspec</text>
      <text x="1188" y="257" font-size="10.5" fill="#6f86ad" text-anchor="end">queue</text>
    </g>`;

  const branches = nodeTop
    ? `    <path d="M852 114 H1024" fill="none" stroke="#2f9c8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 114 C 916 114 932 160 1024 160" fill="none" stroke="#5b8cff" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 114 C 920 114 926 206 1024 206" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 114 C 916 114 930 252 1016 252" fill="none" stroke="#2a3f66" stroke-width="2" stroke-linecap="round" stroke-dasharray="3 5"/>`
    : `    <path d="M852 183 C 920 183 926 114 1024 114" fill="none" stroke="#2f9c8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 926 183 928 160 1024 160" fill="none" stroke="#5b8cff" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 920 183 926 206 1024 206" fill="none" stroke="#ffb454" stroke-width="2" stroke-linecap="round"/>
    <path d="M852 183 C 916 183 926 252 1016 252" fill="none" stroke="#2a3f66" stroke-width="2" stroke-linecap="round" stroke-dasharray="3 5"/>`;

  let loop = '';
  if (feedback === 'running') {
    loop = `    <!-- feedback: the running session reports its status back to the roadmap -->
    <path d="M1204 160 C 1224 160 1234 172 1234 194 L1234 266 C 1234 280 1222 286 1206 286 L 824 286 C 800 286 788 268 788 246 L 788 ${nodeBottom + 14}"
          fill="none" stroke="#2fc9b4" stroke-opacity="0.65" stroke-width="1.6" stroke-dasharray="3 6" stroke-linecap="round"/>
    <path d="M788 ${nodeBottom} L782 ${nodeBottom + 12} H794 Z" fill="#2fc9b4" fill-opacity="0.82"/>
    <text x="1010" y="306" font-size="11.5" fill="#5f7396" text-anchor="middle">status from dspec</text>`;
  } else if (feedback === 'list') {
    loop = `    <!-- feedback: the list reports statuses back to the roadmap -->
    <path d="M1180 270 C 1180 282 1166 286 1152 286 L 824 286 C 800 286 788 268 788 246 L 788 ${nodeBottom + 14}"
          fill="none" stroke="#2fc9b4" stroke-opacity="0.65" stroke-width="1.6" stroke-dasharray="3 6" stroke-linecap="round"/>
    <path d="M788 ${nodeBottom} L782 ${nodeBottom + 12} H794 Z" fill="#2fc9b4" fill-opacity="0.82"/>
    <text x="1010" y="306" font-size="11.5" fill="#5f7396" text-anchor="middle">statuses come from dspec</text>`;
  }

  const bottomCaption = feedback
    ? ''
    : `    <text x="958" y="296" font-size="11.5" fill="#5f7396" text-anchor="middle">auto mode keeps running sessions and the queue moving</text>`;
  const nodeCaption = nodeTop
    ? ''
    : `    <text x="788" y="147" font-size="11" fill="#5f7396" text-anchor="middle">stages · features · deps</text>`;

  return `  <g ${FONT}>
    <g>
      <circle cx="730" cy="${dotY}" r="4" fill="#2fc9b4"/>
      <text x="742" y="${topY}" font-size="11.5" fill="#7fd9c2" letter-spacing="1.2">AUTO MODE</text>
    </g>
    <text x="1024" y="${topY}" font-size="11.5" fill="#5f7396" letter-spacing="1.2">SESSIONS · dspec</text>

${loop}

${branches}

    <g>
      <rect x="724" y="${nodeY}" width="128" height="48" rx="24" fill="#12294a" stroke="#2f4d7e" stroke-width="1.5"/>
      <text x="788" y="${nodeCY + 5}" font-size="14" fill="#cfe0ff" text-anchor="middle">ROADMAP</text>
    </g>
${nodeCaption}

${rowsMarkup}
${bottomCaption}
  </g>`;
}

const AUTO_TOP = autoBlock({ nodeTop: true, feedback: 'none' });
const AUTO_RUN_LOOP = autoBlock({ nodeTop: true, feedback: 'running' });
const AUTO_LIST_LOOP = autoBlock({ nodeTop: true, feedback: 'list' });
const AUTO_CENTER_LOOP = autoBlock({ nodeTop: false, feedback: 'running' });

function bannerSvg(aria, right, extraDefs = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="320" viewBox="0 0 1280 320" role="img" aria-label="${aria}">
  <defs>
${BASE_DEFS}
${extraDefs}
  </defs>

  <rect width="1280" height="320" rx="20" fill="url(#bg)"/>
  <rect width="1280" height="320" rx="20" fill="url(#grid)"/>
  <ellipse cx="1180" cy="-40" rx="360" ry="300" fill="url(#glow)"/>

${ICON}

${LEFT}

${right}
</svg>
`;
}

const variants = {
  stages: {
    name: 'A · Этапы',
    desc: 'Дорожная карта из трёх этапов с прогрессом по фичам: пройденный — бирюзовый, активный — янтарный с «next», будущий — приглушённый. От активного этапа пунктир к своей сессии dspec. Ближе всего к цепочке SPEC → SLICES → ACCEPT из баннера dspec.',
    svg: bannerSvg('dplane — этапы дорожной карты и запуск следующей фичи в сессию dspec', STAGES),
  },
  queue: {
    name: 'B · Очередь фич',
    desc: 'Стек фич со статусами done / next / queued; активная строка через пунктир запускает отдельную сессию dspec. Сильнее всего про очередь и авторежим; правая часть выглядит как «пульт» управления.',
    svg: bannerSvg('dplane — очередь фич и запуск следующей в отдельную сессию dspec', QUEUE),
  },
  route: {
    name: 'C · Маршрут',
    desc: 'Плавный маршрут по этапам-точкам к янтарному маячку play. Самая графичная и лёгкая правая часть, без панелей и списков; перекликается с маршрутом из ранних эскизов знака.',
    svg: bannerSvg('dplane — маршрут по этапам к янтарному маячку play', ROUTE,
      `    <linearGradient id="route" gradientUnits="userSpaceOnUse" x1="726" y1="0" x2="1150" y2="0">
      <stop offset="0" stop-color="#5b8cff"/>
      <stop offset="1" stop-color="#2fc9b4"/>
    </linearGradient>`),
  },
  orchestra: {
    name: 'D · Оркестр сессий',
    desc: 'Один ROADMAP ветвится на три параллельные сессии dspec: выполненная, активная и в очереди. Самый прямой ответ на «оркестрирует»: видно, что фичи идут каждая в своём контексте.',
    svg: bannerSvg('dplane — один план ветвится на параллельные сессии dspec', ORCHESTRA),
  },
  board: {
    name: 'E · Доска этапов',
    desc: 'Три колонки-этапа с карточками фич: пройденные — бирюзовые, активная колонка — янтарная с фичей «next», будущий этап — в очереди. От активной колонки пунктир к своей сессии dspec. Развитие A: этапы видны как доска, а не как цепочка пилюль.',
    svg: bannerSvg('dplane — доска этапов с фичами и запуском сессии dspec', BOARD),
  },
  lanes: {
    name: 'F · Этапы → сессии фич',
    desc: 'Каждый этап — строка: слева этап, справа две его фичи-сессии со статусами. Активный этап янтарный, его следующая фича подсвечена. Гибрид A и D: видно и этапы, и что каждая фича идёт в отдельной сессии.',
    svg: bannerSvg('dplane — этапы и сессии каждой фичи', LANES),
  },
  loop: {
    name: 'G · Оркестр · статусы из dspec',
    desc: 'Оркестр из D плюс обратная связь: от сессий dspec пунктирная стрелка возвращается к ROADMAP с подписью «statuses come from dspec». Подчёркивает, что статусы берутся из dspec, а не хранятся отдельно.',
    svg: bannerSvg('dplane — оркестр сессий dspec с обратной связью статусов', LOOP),
  },
  auto: {
    name: 'H · Авторежим',
    desc: 'Один ROADMAP ведёт список сессий в порядке жизненного цикла: done → running → next → queue. Активная next — янтарная, running — синяя, завершённая — бирюзовая, очередь приглушена. Сверху индикатор AUTO MODE.',
    svg: bannerSvg('dplane — авторежим: сессии done, running, next, queue', AUTO),
  },
  top: {
    name: 'H1 · ROADMAP на строке F-01',
    desc: 'ROADMAP поднят на уровень первой фичи и стоит с ней в одну линию; ветки расходятся вниз-вправо. Без обратной стрелки — чистое сравнение компоновки.',
    svg: bannerSvg('dplane — ROADMAP в одну строку с первой фичей', AUTO_TOP),
  },
  runloop: {
    name: 'H2 · ROADMAP сверху + петля от running',
    desc: 'То же поднятие ROADMAP плюс пунктирная петля от running: сессия отдаёт статус обратно в ROADMAP. Петля идёт справа и снизу, не пересекая ветки; подпись «status from dspec».',
    svg: bannerSvg('dplane — авторежим, ROADMAP сверху и статус от running возвращается в ROADMAP', AUTO_RUN_LOOP),
  },
  listloop: {
    name: 'H3 · ROADMAP сверху + петля от списка',
    desc: 'Поднятие ROADMAP и длинная петля от всего списка сессий (как в G): подпись «statuses come from dspec». Стрелка стартует под нижней строкой, поэтому не спорит с running.',
    svg: bannerSvg('dplane — авторежим, ROADMAP сверху и статусы возвращаются из dspec', AUTO_LIST_LOOP),
  },
  centerloop: {
    name: 'H4 · ROADMAP по центру + петля от running',
    desc: 'Текущая компоновка (ROADMAP по центру списка) плюс длинная петля от running. Сравнение: остаётся ли симметрия или поднятый ROADMAP читается лучше.',
    svg: bannerSvg('dplane — авторежим, ROADMAP по центру и статус от running возвращается в ROADMAP', AUTO_CENTER_LOOP),
  },
};

fs.mkdirSync(OUT, { recursive: true });
for (const [key, v] of Object.entries(variants)) {
  fs.writeFileSync(path.join(OUT, `banner-${key}.svg`), v.svg);
}

// selected banner (H2) is also saved as the project banner asset (used by README)
fs.writeFileSync('D:/YandexDisk/deepseek-harness/default-workspace/dplane/assets/banner.svg', variants.runloop.svg);

function sheetHtml(entries) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>dplane — варианты баннера</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 40px 48px 48px; background: #eef2f8; color: #15233b; font-family: "Segoe UI", Arial, sans-serif; }
  h1 { font-size: 30px; margin: 0 0 6px; letter-spacing: -0.01em; }
  .sub { color: #5a6b86; font-size: 15px; margin-bottom: 26px; }
  .item { margin-bottom: 24px; }
  .name { font-size: 20px; font-weight: 700; margin-bottom: 4px; }
  .desc { font-size: 14px; color: #5a6b86; line-height: 1.42; margin-bottom: 10px; max-width: 1280px; }
  .item img { display: block; width: 1280px; height: 320px; border-radius: 20px; box-shadow: 0 10px 30px rgba(10, 25, 55, .16); }
</style>
</head>
<body>
  <h1>dplane — баннер-растяжка</h1>
  <div class="sub">Тот же каркас, что у dspec: та же растяжка 1280×320, сетка, свечение, иконка слева, название, слоган и чипсы. Правая часть — своя для dplane: этапы, очередь, маршрут или оркестр сессий.</div>
${entries.map(([key, v]) => `  <div class="item">
    <div class="name">${v.name}</div>
    <div class="desc">${v.desc}</div>
    <img src="banner-${key}.svg" alt="">
  </div>`).join('\n')}
</body>
</html>
`;
}

const first = ['stages', 'queue', 'route', 'orchestra'].map((k) => [k, variants[k]]);
const next = ['board', 'lanes', 'loop', 'auto'].map((k) => [k, variants[k]]);
const third = ['top', 'runloop', 'listloop', 'centerloop'].map((k) => [k, variants[k]]);
fs.writeFileSync(path.join(OUT, 'sheet.html'), sheetHtml(first));
fs.writeFileSync(path.join(OUT, 'sheet-2.html'), sheetHtml(next));
fs.writeFileSync(path.join(OUT, 'sheet-3.html'), sheetHtml(third));
console.log('banners done');
