import { open } from 'node:fs/promises';
/**
 * Minimal, bounded MP4/MOV box reader, ported from Baileys 7.2.x
 * (`Utils/audio-duration.ts`, MP4 section) together with `getVideoMetadata`.
 * Every read is bounded and garbage yields undefined instead of throwing.
 */
const CHUNK_SIZE = 64 * 1024;
export const bufferSource = (buffer) => ({
    size: buffer.length,
    read: async (offset, length) => buffer.subarray(offset, offset + Math.min(length, CHUNK_SIZE * 2))
});
export const fileSource = async (file) => {
    const { size } = await file.stat();
    return {
        size,
        read: async (offset, length) => {
            const data = Buffer.alloc(Math.max(0, Math.min(length, CHUNK_SIZE * 2, size - offset)));
            const { bytesRead } = await file.read(data, 0, data.length, offset);
            return data.subarray(0, bytesRead);
        }
    };
};
/** a parse stops listing boxes after this many in total, so a file of tiny boxes can't keep it busy */
const MAX_MP4_BOXES = 65536;
export const newMp4BoxBudget = () => ({ boxes: MAX_MP4_BOXES });
/** lists the boxes between start & end of an MP4/MOV file; start & end of each box exclude its header */
export const readMp4Boxes = async (source, start, end, budget) => {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end && budget.boxes > 0) {
        budget.boxes--;
        const header = await source.read(offset, 16);
        if (header.length < 8) {
            break;
        }
        let size = header.readUInt32BE(0);
        let headerSize = 8;
        if (size === 1) {
            if (header.length < 16) {
                break;
            }
            size = Number(header.readBigUInt64BE(8));
            headerSize = 16;
        }
        else if (size === 0) {
            // a size of 0 means the box runs to the end of its parent
            size = end - offset;
        }
        if (size < headerSize || offset + size > end) {
            break;
        }
        boxes.push({ type: header.toString('latin1', 4, 8), start: offset + headerSize, end: offset + size });
        offset += size;
    }
    return boxes;
};
export const readMp4BoxData = async (source, box, length) => source.read(box.start, Math.min(length, box.end - box.start));
/** the timescale & duration of an mvhd or mdhd box, which share the layout of these two fields */
export const readMp4TimedHeader = async (source, box) => {
    if (!box) {
        return undefined;
    }
    const data = await readMp4BoxData(source, box, 32);
    const isV1 = data[0] === 1;
    // only versions 0 & 1 are defined, so the fields of any other version can't be located
    if ((data[0] !== 0 && !isV1) || data.length < (isV1 ? 32 : 20)) {
        return undefined;
    }
    const timescale = data.readUInt32BE(isV1 ? 20 : 12);
    const duration = isV1 ? data.readBigUInt64BE(24) : BigInt(data.readUInt32BE(16));
    // fragmented MP4s leave the duration at 0, and all 1s means "unknown"
    const unknownDuration = isV1 ? 0xffffffffffffffffn : 0xffffffffn;
    if (!timescale || !duration || duration === unknownDuration) {
        return undefined;
    }
    return { timescale, duration: Number(duration) };
};
/**
 * Reads the duration & display size of an MP4/MOV video from its `moov` box,
 * without loading the file into memory or needing ffmpeg.
 * Returns undefined if the file is not an MP4/MOV or carries neither value.
 */
export async function getVideoMetadata(filePath) {
    const file = await open(filePath, 'r');
    try {
        const source = await fileSource(file);
        const budget = newMp4BoxBudget();
        const moov = (await readMp4Boxes(source, 0, source.size, budget)).find(box => box.type === 'moov');
        if (!moov) {
            return undefined;
        }
        const moovChildren = await readMp4Boxes(source, moov.start, moov.end, budget);
        const metadata = {};
        const mvhd = await readMp4TimedHeader(source, moovChildren.find(box => box.type === 'mvhd'));
        if (mvhd) {
            // WA Web rounds the duration up (WAWebMediaGatherAndSetMetadataNoOpaque)
            const seconds = Math.ceil(mvhd.duration / mvhd.timescale);
            // the proto field is a uint32, which would wrap a larger value from a corrupt v1 box
            if (seconds <= 0xffffffff) {
                metadata.seconds = seconds;
            }
        }
        for (const trak of moovChildren.filter(box => box.type === 'trak')) {
            const trakChildren = await readMp4Boxes(source, trak.start, trak.end, budget);
            const mdia = trakChildren.find(box => box.type === 'mdia');
            const hdlr = mdia && (await readMp4Boxes(source, mdia.start, mdia.end, budget)).find(box => box.type === 'hdlr');
            const tkhd = trakChildren.find(box => box.type === 'tkhd');
            if (!hdlr || !tkhd) {
                continue;
            }
            const handlerType = (await readMp4BoxData(source, hdlr, 12)).toString('latin1', 8, 12);
            if (handlerType !== 'vide') {
                continue;
            }
            const data = await readMp4BoxData(source, tkhd, 96);
            const isV1 = data[0] === 1;
            const matrixOffset = isV1 ? 52 : 40;
            if ((data[0] !== 0 && !isV1) || data.length < matrixOffset + 44) {
                continue;
            }
            // width & height follow the 3x3 matrix, as 16.16 fixed point
            const width = Math.round(data.readUInt32BE(matrixOffset + 36) / 0x10000);
            const height = Math.round(data.readUInt32BE(matrixOffset + 40) / 0x10000);
            if (!width || !height) {
                continue;
            }
            // phones record portrait video as landscape plus a 90/270 degree rotation matrix,
            // which zeroes the matrix's a & d entries; the display size is then the stored one swapped
            const isRotated = data.readInt32BE(matrixOffset) === 0 && data.readInt32BE(matrixOffset + 16) === 0;
            metadata.width = isRotated ? height : width;
            metadata.height = isRotated ? width : height;
            break;
        }
        return metadata.seconds || metadata.width ? metadata : undefined;
    }
    finally {
        await file.close();
    }
}
