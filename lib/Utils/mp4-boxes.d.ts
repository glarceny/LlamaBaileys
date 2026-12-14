export const bufferSource: (buffer: Buffer) => any;
export const fileSource: (file: any) => Promise<any>;
export const newMp4BoxBudget: () => { boxes: number };
export const readMp4Boxes: (source: any, start: number, end: number, budget: any) => Promise<{ type: string; start: number; end: number }[]>;
export const readMp4BoxData: (source: any, box: any, length: number) => Promise<Buffer>;
export const readMp4TimedHeader: (source: any, box: any) => Promise<{ timescale: number; duration: number } | undefined>;
export function getVideoMetadata(filePath: string): Promise<{ seconds?: number; width?: number; height?: number } | undefined>;
