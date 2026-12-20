export const VIDEO_MAX_SECONDS = 90;
export const VIDEO_CHUNK_BYTES = 1024 * 1024;
export const VIDEO_MAX_BYTES = 128 * VIDEO_CHUNK_BYTES;
export const VIDEO_LINK_MAX_LENGTH = 2000;

export function isVideoLink(value: string) {
  // Only historical links are read. Reject malformed destinations before redirecting.
  if (value.length > VIDEO_LINK_MAX_LENGTH || [...value].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127) || !/^https:\/\/[^/?#\\\s][^\\\s]*$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}
