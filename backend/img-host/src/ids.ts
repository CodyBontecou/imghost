/** Random public identifier: 16 random bytes (128 bits) as 32 lowercase hex characters. */
export function generatePublicId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
