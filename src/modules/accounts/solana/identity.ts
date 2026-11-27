import bs58 from 'bs58';

export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

function parseBase58(value: string, length: number, maximum: number): string {
  if (!value || value.length > maximum || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(value) || bs58.decode(value).length !== length) {
    throw new TypeError('Invalid Solana base58 value');
  }
  return value;
}

export const parseSolanaAddress = (value: string): string => parseBase58(value, 32, 44);
export const parseSolanaSignature = (value: string): string => parseBase58(value, 64, 88);
