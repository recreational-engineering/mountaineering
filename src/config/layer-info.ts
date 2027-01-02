import type { LayerId } from '../types';

/** What the info button of each layer explains: what the colors mean, where they come from, what to mind. */
export const LAYER_INFO: Record<LayerId, string> = {
  sun: 'Sunlit ground and the shadows of the mountains at the selected minute, computed from the terrain for a clear sky.',
  cloud:
    'Red ground has a cloud straight above it, green ground has none. The grey 3D shapes are clouds up to 4000 m. Past hours show the clouds that the Meteosat satellite saw, by EUMETSAT. Within 3 hours after its newest picture they turn into the forecast by MeteoSwiss, with cloud altitudes by DWD. The time slider is blue as far as the pictures reach and shows when the newest was taken. Without pictures, every hour is forecast. How well the satellite finds clouds at night has not been checked.',
  wind: 'Forecast wind by MeteoSwiss, adjusted to the terrain: stronger on ridges and windward slopes, weaker in the lee.',
  temp: 'Air temperature 2 m above the ground, adjusted to the altitude of every slope. Forecast by MeteoSwiss.',
  precip:
    'Dry ground shows the sky above it, sun or cloud. Rain and snow are darker with more water per hour. Lightning marks where the forecast says it can occur. In Switzerland and Austria, past hours show the rain and snow that radar and rain gauges measured, by MeteoSwiss and GeoSphere Austria, and the sky that the Meteosat satellite saw, by EUMETSAT. Whether it fell as rain or snow comes from the forecast. Within 3 hours after the newest measurement the forecast by MeteoSwiss takes over. Up to 50 km around Austria the measurements count less and less. The time slider is blue as far as the measurements at the centre of the map reach. Farther out, such as in France and most of Italy, all precipitation is forecast. Radar can miss precipitation behind mountains.',
  'avalanche-detail':
    'Exposure to dry slab avalanches, computed with the SLABS-1LR model from slope angle, altitude, aspect and the official bulletin. It does not know runouts, remote triggering or local weak layers. A planning aid only: green or uncolored does not mean safe.',
  'avalanche-official':
    'Danger level of the official avalanche bulletin for each region. Hatched regions have no bulletin.',
  slope: 'Steepness of the ground, computed from the terrain model.',
  'snow-height': 'Forecast snow depth on the ground by MeteoSwiss.',
  'snow-quality':
    'How fresh the snow is, from 0 to 100: the time since the last snowfall and its amount, lowered by rain and by temperatures above 0 °C.',
  'new-snow-24': 'Forecast fresh snow of the 24 hours before the selected time, without settling.',
  'new-snow-72': 'Forecast fresh snow of the 72 hours before the selected time, without settling.',
  zones:
    'No access: closed on the selected day. Restricted: nature reserves and other areas with rules, such as staying on the paths. Tap an area for its rules. From OpenStreetMap, the Bavarian environment agency (LfU) and the Swiss federal wildlife areas. Areas can be missing, so signs on site count.',
  'satellite-snow':
    'Snow or bare ground in the newest cloud-free Sentinel-2 image of the last 30 days. Trees can hide the snow below them.',
};
