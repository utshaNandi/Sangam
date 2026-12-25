/**
 * Shared Frontend Academic & Tenant Matching Utilities
 *
 * Pure ES module mirroring server/utils/academicMatchers.js (verified identical
 * by tests/phase_3b1b_attendance_validation.test.mjs) so browser and backend
 * roster/filtering logic share identical canonical semantics with zero server/
 * imports in the Vite client bundle.
 */

export const CANONICAL_DEPARTMENT_MAP = Object.freeze({
  'CSE AI': 'Computer Science',
  'CSE': 'Computer Science',
  'Computer Science': 'Computer Science',
  'Computer Science and Engineering': 'Computer Science',
  'Computer Science & Engineering': 'Computer Science',
  'IT': 'Information Technology',
  'Information Technology': 'Information Technology',
  'Information Tech': 'Information Technology',
  'ECE': 'Electronics & Communication',
  'Electronics & Communication': 'Electronics & Communication',
  'Electronics and Communication': 'Electronics & Communication',
  'Electronics and Communication Engineering': 'Electronics & Communication',
  'Electronics & Communication Engineering': 'Electronics & Communication',
  'EE': 'Electrical Engineering',
  'Electrical Engineering': 'Electrical Engineering',
  'Electrical': 'Electrical Engineering',
  'ME': 'Mechanical Engineering',
  'Mechanical Engineering': 'Mechanical Engineering',
  'Mechanical': 'Mechanical Engineering',
  'CE': 'Civil Engineering',
  'Civil Engineering': 'Civil Engineering',
  'Civil': 'Civil Engineering',
  'BT': 'Biotechnology',
  'Biotechnology': 'Biotechnology',
  'Biotech': 'Biotechnology',
  'Management': 'Management'
});

const KNOWN_DEPT_SECTION_PREFIXES = ['CSE', 'IT', 'ECE', 'EE', 'ME', 'CE', 'BT'];

export function normalizeDeptStr(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Returns a normalized non-empty institution identifier or null if missing/invalid.
 * Never returns a hardcoded default institution fallback.
 */
export function normalizeInstitution(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isSameInstitution(a, b) {
  const instA = normalizeInstitution(a);
  const instB = normalizeInstitution(b);
  if (!instA || !instB) return false;
  return instA === instB;
}

export function getCanonicalDepartment(dept) {
  if (!dept) return '';
  const norm = normalizeDeptStr(dept);

  if (
    norm === 'cse' ||
    norm === 'cs' ||
    norm === 'computerscience' ||
    norm === 'computerscienceandengineering' ||
    norm === 'computerscienceengineering' ||
    norm === 'cseengineering' ||
    norm === 'cseai' ||
    norm === 'computerscienceartificialintelligence' ||
    norm === 'computerscienceengineeringartificialintelligence'
  ) {
    return 'Computer Science';
  }
  if (norm === 'it' || norm === 'informationtechnology' || norm === 'informationtech' || norm === 'itengineering' || norm === 'infotech') {
    return 'Information Technology';
  }
  if (
    norm === 'ece' ||
    norm === 'electronicscommunication' ||
    norm === 'electronicsandcommunication' ||
    norm === 'electronicsandcommunicationengineering' ||
    norm === 'electronicscommunicationengineering' ||
    norm === 'eceengineering'
  ) {
    return 'Electronics & Communication';
  }
  if (norm === 'ee' || norm === 'electrical' || norm === 'electricalengineering' || norm === 'eeengineering') {
    return 'Electrical Engineering';
  }
  if (norm === 'me' || norm === 'mech' || norm === 'mechanical' || norm === 'mechanicalengineering' || norm === 'meengineering') {
    return 'Mechanical Engineering';
  }
  if (norm === 'ce' || norm === 'civil' || norm === 'civilengineering' || norm === 'ceengineering') {
    return 'Civil Engineering';
  }
  if (norm === 'bt' || norm === 'biotech' || norm === 'biotechnology' || norm === 'biotechnologyengineering' || norm === 'btengineering') {
    return 'Biotechnology';
  }
  if (norm === 'management' || norm === 'businessadministration' || norm === 'mba' || norm === 'bba' || norm === 'business' || norm === 'mgmt') {
    return 'Management';
  }

  const direct = CANONICAL_DEPARTMENT_MAP[dept];
  if (direct) return direct;

  for (const [key, val] of Object.entries(CANONICAL_DEPARTMENT_MAP)) {
    if (normalizeDeptStr(key) === norm) {
      return val;
    }
  }

  return String(dept).trim();
}

export function getDepartmentAliases(dept) {
  if (!dept) return [];
  const c = getCanonicalDepartment(dept);
  const normC = normalizeDeptStr(c);
  const normD = normalizeDeptStr(dept);
  const set = new Set([dept]);
  if (c) set.add(c);

  for (const [key, val] of Object.entries(CANONICAL_DEPARTMENT_MAP)) {
    if (
      normalizeDeptStr(val) === normC ||
      normalizeDeptStr(key) === normC ||
      normalizeDeptStr(val) === normD ||
      normalizeDeptStr(key) === normD
    ) {
      set.add(key);
      set.add(val);
    }
  }
  return Array.from(set);
}

export function isMatchingDepartment(d1, d2) {
  if (!d1 || !d2) return false;
  if (d1 === d2) return true;
  const n1 = normalizeDeptStr(d1);
  const n2 = normalizeDeptStr(d2);
  if (n1 === n2) return true;

  const c1 = getCanonicalDepartment(d1);
  const c2 = getCanonicalDepartment(d2);
  return Boolean(c1 && c2 && normalizeDeptStr(c1) === normalizeDeptStr(c2));
}

export function isMatchingYear(y1, y2) {
  if (!y1 || !y2) return false;
  const s1 = String(y1).trim().toLowerCase();
  const s2 = String(y2).trim().toLowerCase();
  if (s1 === s2) return true;

  const d1 = s1.match(/\d+/)?.[0];
  const d2 = s2.match(/\d+/)?.[0];
  return Boolean(d1 && d2 && d1 === d2);
}

export function extractSectionCode(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const cleaned = String(raw).trim().toUpperCase().replace(/\s+/g, ' ');
  if (!cleaned) return null;

  const secMatch = cleaned.match(/^(?:SECTION|SEC)[\s_-]*([A-Z0-9]+)$/);
  if (secMatch && secMatch[1]) {
    return secMatch[1];
  }

  const deptPrefixPattern = new RegExp(`^(?:${KNOWN_DEPT_SECTION_PREFIXES.join('|')})[\\s_-]+([A-Z0-9]+)$`);
  const deptMatch = cleaned.match(deptPrefixPattern);
  if (deptMatch && deptMatch[1]) {
    return deptMatch[1];
  }

  const bare = cleaned.replace(/[^A-Z0-9]/g, '');
  return bare || null;
}

export function isMatchingSection(s1, s2) {
  const c1 = extractSectionCode(s1);
  const c2 = extractSectionCode(s2);
  if (!c1 || !c2) return false;
  return c1 === c2;
}
