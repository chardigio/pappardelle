export function sha256(text: string): string {
	return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}
