import { File as Hdf5File } from 'jsfive';
import { precipPictureOf, type PrecipPicture, type PrecipSourceId } from './measured-precip-sources';

/** Reads the HDF5 files of the weather services. Runs in a worker, because it takes up to a second. */

const HOUR_MS = 3_600_000;
/** North-west corner of MeteoSwiss's radar grid in LV95. */
const SWISS_GRID = { west: 2_255_000, north: 1_480_000 };
const GEOSPHERE_EPOCH = Date.UTC(1961, 0, 1);

/**
 * What a whole number in a file of GeoSphere stands for, in mm. jsfive does not reach the notes of
 * these files, so this looks for the number behind its name.
 */
function geosphereUnit(data: ArrayBuffer): number {
  const name = 'scale_factor';
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  for (let at = bytes.indexOf(name.charCodeAt(0)); at >= 0; at = bytes.indexOf(name.charCodeAt(0), at + 1)) {
    if (![...name].every((c, i) => bytes[at + i] === c.charCodeAt(0))) continue;
    const from = at + name.length;
    for (let i = from; i < Math.min(from + 64, bytes.length - 8); i++) {
      const v = view.getFloat64(i, true);
      if ([1, 0.1, 0.01, 0.001, 0.0001].includes(v)) return v;
    }
  }
  throw new Error('The file does not say what its numbers stand for');
}

/** Texts in these files end with a zero byte. */
const textOf = (v: unknown) => String(v).replaceAll('\0', '');

/** The sums in a file by the end of their hour. */
export function readPrecipFile(id: PrecipSourceId, data: ArrayBuffer): Array<[number, PrecipPicture]> {
  const file = new Hdf5File(data);
  if (id === 'meteoswiss') {
    const sums = file.get('dataset1/data1/data');
    const what = file.get('dataset1/what').attrs;
    const { xscale, yscale } = file.get('where').attrs;
    const [dx, dy] = [Number(xscale), Number(yscale)];
    const [rows, cols] = sums.shape;
    const end = Date.parse(
      textOf(what.enddate).replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3') + textOf(what.endtime).replace(/(\d\d)(\d\d)(\d\d)/, 'T$1:$2:$3Z')
    );
    const grid = {
      values: sums.value, offset: 0, cols, rows, unit: 1,
      x: SWISS_GRID.west + dx / 2, y: SWISS_GRID.north - dy / 2, dx, dy: -dy,
    };
    return [[end, precipPictureOf(id, grid)]];
  }
  const sums = file.get('tp');
  const [x, y, seconds] = ['x', 'y', 'time'].map((name) => file.get(name).value);
  const [steps, rows, cols] = sums.shape;
  const { value: values } = sums;
  const unit = geosphereUnit(data);
  return Array.from({ length: steps }, (_, k) => {
    const grid = {
      values, offset: k * rows * cols, cols, rows, unit,
      x: Number(x[0]), y: Number(y[0]), dx: Number(x[1]) - Number(x[0]), dy: Number(y[1]) - Number(y[0]),
    };
    const end = Math.round((GEOSPHERE_EPOCH + Number(seconds[k]) * 1000) / HOUR_MS) * HOUR_MS;
    return [end, precipPictureOf(id, grid)];
  });
}
