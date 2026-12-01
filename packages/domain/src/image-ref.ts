/**
 * True when an image reference names a fixed version: a digest ref (`name@sha256:...`) or a ref with a
 * non-empty tag other than `latest`. An untagged or `latest` ref floats, so it cannot identify a version.
 * The tag is read after the last path segment because a registry port (`host:5000/image`) also contains a colon.
 */
export function isPinnedImageRef(ref: string): boolean {
  if (ref.includes('@')) return true;
  const lastSegment = ref.slice(ref.lastIndexOf('/') + 1);
  const colon = lastSegment.indexOf(':');
  if (colon === -1) return false;
  const tag = lastSegment.slice(colon + 1);
  return tag !== '' && tag !== 'latest';
}
