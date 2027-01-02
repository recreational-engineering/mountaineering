/** The part of jsfive that the app uses. It reads HDF5 files, the package has no types. */
declare module 'jsfive' {
  interface Item {
    attrs: Record<string, unknown>;
  }
  interface Dataset extends Item {
    shape: number[];
    value: ArrayLike<number>;
  }
  export class File {
    constructor(data: ArrayBuffer, name?: string);
    get(path: string): Dataset;
  }
}
