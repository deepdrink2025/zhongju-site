export function mediaMime(bytes, kind) {
  const text = (start, len) => bytes.toString('latin1', start, start + len);
  if (text(4, 4) === 'ftyp') return kind === 'video' ? 'video/mp4' : 'audio/mp4';
  if (text(0, 4) === 'RIFF') {
    if (kind === 'video' && text(8, 4) === 'AVI ') return 'video/x-msvideo';
    if (kind === 'audio' && text(8, 4) === 'WAVE') return 'audio/wav';
  }
  if (bytes.subarray(0, 4).toString('hex') === '1a45dfa3')
    return kind === 'video' ? 'video/webm' : 'audio/webm';
  if (kind !== 'audio') return null;
  if (text(0, 4) === 'OggS') return 'audio/ogg';
  if (text(0, 4) === 'fLaC') return 'audio/flac';
  if (text(0, 5) === '#!AMR') return 'audio/amr';
  if (text(0, 3) === 'ID3') return 'audio/mpeg';
  if (bytes[0] === 255 && (bytes[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return null;
}

export function validDocument(ext, bytes) {
  if (ext === '.pdf') return /^%PDF-[12]\.\d/.test(bytes.subarray(0, 8).toString('ascii'));
  if (['.docx', '.xlsx', '.pptx'].includes(ext))
    return bytes.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]));
  if (['.doc', '.xls', '.ppt'].includes(ext))
    return (
      bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1' ||
      bytes.toString('ascii', 0, 100).trimStart().startsWith('{\\rtf')
    );
  return (
    ['.txt', '.md', '.csv'].includes(ext) &&
    (!bytes.includes(0) || [0xfffe, 0xfeff].includes(bytes.length >= 2 ? bytes.readUInt16BE(0) : 0))
  );
}
