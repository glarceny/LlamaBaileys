export const encodeVarint: (value: number) => Buffer;
export const stringField: (field: number, value: string) => Buffer;
export const bytesField: (field: number, data: any) => Buffer;
export const varintField: (field: number, value: number) => Buffer;
export function readFields(buf: any): Generator<{
    field: number;
    wireType: number;
    value: number | Uint8Array;
}>;
