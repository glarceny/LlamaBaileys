export { bufferSource, fileSource } from './mp4-boxes.js';
export type ByteSource = {
    size: number;
    /** returns up to `length` bytes at `offset`; fewer only at the end of the source */
    read(offset: number, length: number): Promise<Buffer>;
};
/** the duration in seconds of the audio in `source`, or undefined if the format isn't recognised */
export function readAudioDuration(source: ByteSource): Promise<number | undefined>;
