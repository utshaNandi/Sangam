import { isImageFile, isPdfFile } from './fileKind.js';

const ICON_PATHS = {
  search: '<path d="m21 21-4.34-4.34" /><circle cx="11" cy="11" r="8" />',
  plus: '<path d="M5 12h14" /><path d="M12 5v14" />',
  'chevron-left': '<path d="m15 18-6-6 6-6" />',
  'chevron-right': '<path d="m9 18 6-6-6-6" />',
  'chevron-down': '<path d="m6 9 6 6 6-6" />',
  'folder-plus': '<path d="M12 10v6" /><path d="M9 13h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />',
  upload: '<path d="M12 3v12" /><path d="m17 8-5-5-5 5" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />',
  'folder-up': '<path d="M20 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2Z"/><path d="M12 16v-6m-3 3 3-3 3 3"/>',
  ellipsis: '<circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" />',
  download: '<path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" />',
  x: '<path d="M18 6 6 18" /><path d="m6 6 12 12" />',
  'layout-grid': '<rect width="7" height="7" x="3" y="3" rx="1" /><rect width="7" height="7" x="14" y="3" rx="1" /><rect width="7" height="7" x="14" y="14" rx="1" /><rect width="7" height="7" x="3" y="14" rx="1" />',
  list: '<path d="M3 5h.01" /><path d="M3 12h.01" /><path d="M3 19h.01" /><path d="M8 5h13" /><path d="M8 12h13" /><path d="M8 19h13" />',
  'arrow-down-wide-narrow': '<path d="m3 16 4 4 4-4" /><path d="M7 20V4" /><path d="M11 4h10" /><path d="M11 8h7" /><path d="M11 12h4" />',
  'calendar-days': '<path d="M8 2v3" /><path d="M16 2v3" /><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18" /><path d="M8 13h.01" /><path d="M12 13h.01" /><path d="M16 13h.01" /><path d="M8 17h.01" /><path d="M12 17h.01" /><path d="M16 17h.01" />',
  'panel-left': '<rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" />',
  'hard-drive': '<path d="M10 16h.01" /><path d="M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /><path d="M21.946 12.013H2.054" /><path d="M6 16h.01" />',
  image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />',
  file: '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" /><path d="M14 2v5a1 1 0 0 0 1 1h5" />',
  expand: '<path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5"/>',
  shrink: '<path d="M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5"/>',
  'arrow-left': '<path d="M20 12H4m7-7-7 7 7 7"/>',
  'arrow-right': '<path d="M4 12h16m-7-7 7 7-7 7"/>',
};

export function RefIcon({ name, size = 18 }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      dangerouslySetInnerHTML={{ __html: ICON_PATHS[name] || '' }}
    />
  );
}

export function PaperclipIcon() {
  return (
    <svg
      aria-hidden="true"
      width="21"
      height="21"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m20.5 11.5-9.3 9.2a6 6 0 0 1-8.5-8.5l10-10a4 4 0 0 1 5.7 5.7L8.5 17.8a2 2 0 0 1-2.8-2.9l9.1-9" />
    </svg>
  );
}

export function FileTypeMark({ file, size = 23, forCard = false }) {
  if (isImageFile(file)) {
    return <RefIcon name="image" size={forCard ? 26 : size} />;
  }
  if (isPdfFile(file)) {
    return (
      <svg width={forCard ? 28 : 24} height={forCard ? 31 : 27} viewBox="0 0 24 27" aria-hidden="true">
        <path d="M5 1H15L21 7V23Q21 26 18 26H5Q2 26 2 23V4Q2 1 5 1" fill="#fff1f0" stroke="#f17668" />
        <path d="M15 1V7H21" fill="#ffc2ba" stroke="#f17668" />
        <rect x="0" y="12" width="21" height="10" rx="2" fill="#e95448" />
        <text x="2.4" y="19.6" fontSize="8" fontWeight="750" fill="white">PDF</text>
      </svg>
    );
  }
  return <RefIcon name="file" size={forCard ? 26 : size} />;
}

export function FolderArt({ color }) {
  return (
    <span className="folder-art" aria-hidden="true" style={{ '--folder': color }}>
      <i className="sheet" />
      <i className="sheet" />
      <i className="sheet" />
      <i className="flap" />
    </span>
  );
}

/**
 * Exact SVG clip-paths from study-material-reference/dist/index.html.
 * Both outlines use the same notch, offset by the existing cover inset.
 */
export function CutoutClipDefs() {
  return (
    <svg width="0" height="0" aria-hidden="true" focusable="false" style={{ position: 'absolute' }}>
      <defs>
        <path
          id="corner-outline"
          d="M0 234 C0 199 26 173 61 173 H103 C138 173 164 147 164 112 V65 C164 28 192 0 229 0 H1200 V1500 H0Z"
        />
        <clipPath id="card-outline" clipPathUnits="objectBoundingBox">
          <use href="#corner-outline" transform="scale(.001 .00072622)" />
        </clipPath>
        <clipPath id="preview-outline" clipPathUnits="objectBoundingBox">
          <use href="#corner-outline" transform="scale(.00113379 .00179138)" />
        </clipPath>
      </defs>
    </svg>
  );
}
