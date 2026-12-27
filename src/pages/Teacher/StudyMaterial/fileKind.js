export const FOLDER_COLORS = ['#649ff0', '#f4b541', '#52b88e', '#a38aee', '#f28c6e'];

export function isPdfFile(f) {
  if (!f) return false;
  return f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
}

export function isImageFile(f) {
  if (!f) return false;
  return (
    /^image\/(jpeg|jpg|png|webp|gif|avif|bmp)$/i.test(f.type || '') ||
    /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(f.name || '')
  );
}
