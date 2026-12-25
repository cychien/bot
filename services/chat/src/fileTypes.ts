const MEDIA = new Map([
  ["mp4", "video/mp4"], ["m4v", "video/mp4"], ["webm", "video/webm"], ["mov", "video/quicktime"], ["ogv", "video/ogg"],
  ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"], ["aac", "audio/aac"], ["wav", "audio/wav"], ["flac", "audio/flac"],
  ["ogg", "audio/ogg"], ["oga", "audio/ogg"], ["opus", "audio/ogg"], ["weba", "audio/webm"],
]);
const PLAYABLE = new Set(MEDIA.values());

export function extension(name: string): string {
  return /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
}

export function mediaType(name: string, mime = ""): string | undefined {
  return PLAYABLE.has(mime) ? mime : MEDIA.get(extension(name));
}
