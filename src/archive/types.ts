/**
 * Archive Inspector Types
 *
 * Shared interfaces used across all archive parsing modules.
 */

export interface ArchiveInfo {
  format: 'rar4' | 'rar5' | '7z' | 'zip' | 'unknown';
  encrypted: boolean;
  compression: 'stored' | 'compressed' | 'unknown';
  files: ArchiveFile[];
  hasNestedArchive: boolean;
  hasISO: boolean;
  /** The archive's encrypted header was decrypted with the password given and its checksum matched: the password
   *  is the archive's (7z). Names readable while the contents are encrypted prove nothing, so leave it unset there. */
  passwordProven?: boolean;
}

export interface ArchiveFile {
  name: string;
  size: number;
  compressed: boolean;
}

export interface UsenetConfig {
  host: string;
  port: number;
  useTLS: boolean;
  username: string;
  password: string;
}

/**
 * Info extracted from a kEncodedHeader's StreamsInfo.
 * Tells us where the LZMA-compressed file catalog is stored in the archive.
 */
export interface EncodedHeaderInfo {
  packPos: number;       // Offset from byte 32 in archive where packed data starts
  packSize: number;      // Size of packed (compressed) data
  unpackSize: number;    // Expected size of unpacked data
  coderProps: Buffer;    // Codec properties (LZMA1: 5 bytes, LZMA2: 1 byte)
  codecType: 'none' | 'lzma1' | 'lzma2';  // Detected compression codec
  encrypted: boolean;    // Whether AES encryption was detected
  unpackCRC?: number;    // CRC32 of the unpacked header, when the archive gives one
  aesProps?: {           // AES-256 coder properties (for decryption)
    numCyclesPower: number;
    salt: Buffer;
    iv: Buffer;
  };
}
