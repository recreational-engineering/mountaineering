import type { SavedTour, SearchSuggestion } from '../types';

export interface AlpsPoi {
  id: string;
  name: string;
  altNames?: string[];
  region: string;
  country: string;
  kind: 'peak' | 'hut' | 'city';
  lat: number;
  lng: number;
  elevationM: number;
}

export const ALPS_POIS: AlpsPoi[] = [
  // === Cities, Towns & Valley Hubs ===
  {
    id: 'poi-innsbruck',
    name: 'Innsbruck',
    altNames: ['Nordkette'],
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.2692,
    lng: 11.4041,
    elevationM: 574,
  },
  {
    id: 'poi-achensee',
    name: 'Achensee',
    altNames: ['Aachensee', 'Tiroler Meer'],
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.4567,
    lng: 11.7072,
    elevationM: 929,
  },
  {
    id: 'poi-pertisau',
    name: 'Pertisau',
    altNames: ['Pertisau am Achensee'],
    region: 'Achensee',
    country: 'AT',
    kind: 'city',
    lat: 47.4394,
    lng: 11.6986,
    elevationM: 952,
  },
  {
    id: 'poi-maurach',
    name: 'Maurach',
    altNames: ['Maurach am Achensee', 'Eben am Achensee'],
    region: 'Achensee',
    country: 'AT',
    kind: 'city',
    lat: 47.4203,
    lng: 11.7517,
    elevationM: 955,
  },
  {
    id: 'poi-mayrhofen',
    name: 'Mayrhofen',
    altNames: ['Zillertal'],
    region: 'Zillertal',
    country: 'AT',
    kind: 'city',
    lat: 47.1667,
    lng: 11.8639,
    elevationM: 633,
  },
  {
    id: 'poi-garmisch',
    name: 'Garmisch-Partenkirchen',
    altNames: ['Garmisch', 'GAP'],
    region: 'Bavaria',
    country: 'DE',
    kind: 'city',
    lat: 47.4917,
    lng: 11.0955,
    elevationM: 708,
  },
  {
    id: 'poi-zell-am-see',
    name: 'Zell am See',
    region: 'Salzburg',
    country: 'AT',
    kind: 'city',
    lat: 47.3235,
    lng: 12.7968,
    elevationM: 757,
  },
  {
    id: 'poi-kaprun',
    name: 'Kaprun',
    region: 'Salzburg',
    country: 'AT',
    kind: 'city',
    lat: 47.2725,
    lng: 12.7594,
    elevationM: 786,
  },
  {
    id: 'poi-zermatt',
    name: 'Zermatt',
    region: 'Valais',
    country: 'CH',
    kind: 'city',
    lat: 46.0207,
    lng: 7.7491,
    elevationM: 1608,
  },
  {
    id: 'poi-chamonix',
    name: 'Chamonix',
    altNames: ['Chamonix-Mont-Blanc'],
    region: 'Haute-Savoie',
    country: 'FR',
    kind: 'city',
    lat: 45.9237,
    lng: 6.8694,
    elevationM: 1035,
  },
  {
    id: 'poi-grindelwald',
    name: 'Grindelwald',
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'city',
    lat: 46.6242,
    lng: 8.0414,
    elevationM: 1034,
  },
  {
    id: 'poi-bolzano',
    name: 'Bolzano',
    altNames: ['Bozen'],
    region: 'South Tyrol',
    country: 'IT',
    kind: 'city',
    lat: 46.4983,
    lng: 11.3548,
    elevationM: 262,
  },
  {
    id: 'poi-cortina',
    name: "Cortina d'Ampezzo",
    altNames: ['Cortina'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'city',
    lat: 46.5405,
    lng: 12.1357,
    elevationM: 1224,
  },
  {
    id: 'poi-st-anton',
    name: 'St. Anton am Arlberg',
    altNames: ['Sankt Anton', 'Arlberg'],
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.1296,
    lng: 10.2682,
    elevationM: 1304,
  },
  {
    id: 'poi-soelden',
    name: 'Sölden',
    altNames: ['Soelden', 'Ötztal'],
    region: 'Ötztal',
    country: 'AT',
    kind: 'city',
    lat: 46.9655,
    lng: 11.0076,
    elevationM: 1368,
  },
  {
    id: 'poi-neustift',
    name: 'Neustift im Stubaital',
    altNames: ['Neustift', 'Stubaital'],
    region: 'Stubai',
    country: 'AT',
    kind: 'city',
    lat: 47.1103,
    lng: 11.3075,
    elevationM: 993,
  },
  {
    id: 'poi-bad-gastein',
    name: 'Bad Gastein',
    region: 'Salzburg',
    country: 'AT',
    kind: 'city',
    lat: 47.1154,
    lng: 13.1347,
    elevationM: 1002,
  },
  {
    id: 'poi-davos',
    name: 'Davos',
    region: 'Graubünden',
    country: 'CH',
    kind: 'city',
    lat: 46.8027,
    lng: 9.836,
    elevationM: 1560,
  },
  {
    id: 'poi-st-moritz',
    name: 'St. Moritz',
    altNames: ['Sankt Moritz', 'Engadin'],
    region: 'Graubünden',
    country: 'CH',
    kind: 'city',
    lat: 46.4908,
    lng: 9.8355,
    elevationM: 1822,
  },
  {
    id: 'poi-engelberg',
    name: 'Engelberg',
    region: 'Obwalden',
    country: 'CH',
    kind: 'city',
    lat: 46.8211,
    lng: 8.4013,
    elevationM: 1000,
  },
  {
    id: 'poi-verbier',
    name: 'Verbier',
    region: 'Valais',
    country: 'CH',
    kind: 'city',
    lat: 46.0961,
    lng: 7.2286,
    elevationM: 1500,
  },
  {
    id: 'poi-courmayeur',
    name: 'Courmayeur',
    region: 'Aosta Valley',
    country: 'IT',
    kind: 'city',
    lat: 45.7969,
    lng: 6.9689,
    elevationM: 1224,
  },
  {
    id: 'poi-berchtesgaden',
    name: 'Berchtesgaden',
    region: 'Bavaria',
    country: 'DE',
    kind: 'city',
    lat: 47.6305,
    lng: 13.0018,
    elevationM: 572,
  },
  {
    id: 'poi-salzburg',
    name: 'Salzburg',
    region: 'Salzburg',
    country: 'AT',
    kind: 'city',
    lat: 47.8095,
    lng: 13.055,
    elevationM: 424,
  },
  {
    id: 'poi-bled',
    name: 'Bled',
    region: 'Julian Alps',
    country: 'SI',
    kind: 'city',
    lat: 46.3683,
    lng: 14.1146,
    elevationM: 501,
  },
  {
    id: 'poi-kranjska-gora',
    name: 'Kranjska Gora',
    region: 'Julian Alps',
    country: 'SI',
    kind: 'city',
    lat: 46.4845,
    lng: 13.7857,
    elevationM: 806,
  },
  {
    id: 'poi-kitzbuehel',
    name: 'Kitzbühel',
    altNames: ['Kitzbuehel'],
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.4492,
    lng: 12.3919,
    elevationM: 762,
  },
  {
    id: 'poi-saas-fee',
    name: 'Saas-Fee',
    region: 'Valais',
    country: 'CH',
    kind: 'city',
    lat: 46.1095,
    lng: 7.9288,
    elevationM: 1800,
  },
  {
    id: 'poi-lauterbrunnen',
    name: 'Lauterbrunnen',
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'city',
    lat: 46.5935,
    lng: 7.9091,
    elevationM: 795,
  },
  {
    id: 'poi-bormio',
    name: 'Bormio',
    region: 'Lombardy',
    country: 'IT',
    kind: 'city',
    lat: 46.4682,
    lng: 10.3721,
    elevationM: 1225,
  },
  {
    id: 'poi-ehrwald',
    name: 'Ehrwald',
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.4003,
    lng: 10.9183,
    elevationM: 994,
  },
  {
    id: 'poi-seefeld',
    name: 'Seefeld in Tirol',
    altNames: ['Seefeld'],
    region: 'Tirol',
    country: 'AT',
    kind: 'city',
    lat: 47.3292,
    lng: 11.1892,
    elevationM: 1180,
  },

  // === Iconic Alpine Peaks ===
  {
    id: 'poi-zugspitze',
    name: 'Zugspitze',
    region: 'Wetterstein',
    country: 'DE/AT',
    kind: 'peak',
    lat: 47.4211,
    lng: 10.9854,
    elevationM: 2962,
  },
  {
    id: 'poi-kitzsteinhorn',
    name: 'Kitzsteinhorn',
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'peak',
    lat: 47.1881,
    lng: 12.6875,
    elevationM: 3203,
  },
  {
    id: 'poi-matterhorn',
    name: 'Matterhorn',
    altNames: ['Monte Cervino', 'Cervin'],
    region: 'Valais',
    country: 'CH/IT',
    kind: 'peak',
    lat: 45.9766,
    lng: 7.6585,
    elevationM: 4478,
  },
  {
    id: 'poi-mont-blanc',
    name: 'Mont Blanc',
    altNames: ['Monte Bianco'],
    region: 'Mont Blanc Massif',
    country: 'FR/IT',
    kind: 'peak',
    lat: 45.8326,
    lng: 6.8652,
    elevationM: 4808,
  },
  {
    id: 'poi-eiger',
    name: 'Eiger',
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'peak',
    lat: 46.5776,
    lng: 8.0054,
    elevationM: 3967,
  },
  {
    id: 'poi-moench',
    name: 'Mönch',
    altNames: ['Moench'],
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'peak',
    lat: 46.5586,
    lng: 7.9972,
    elevationM: 4107,
  },
  {
    id: 'poi-jungfrau',
    name: 'Jungfrau',
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'peak',
    lat: 46.5369,
    lng: 7.9625,
    elevationM: 4158,
  },
  {
    id: 'poi-grossglockner',
    name: 'Großglockner',
    altNames: ['Grossglockner'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'peak',
    lat: 47.0742,
    lng: 12.6939,
    elevationM: 3798,
  },
  {
    id: 'poi-wildspitze',
    name: 'Wildspitze',
    region: 'Ötztal Alps',
    country: 'AT',
    kind: 'peak',
    lat: 46.8853,
    lng: 10.8672,
    elevationM: 3768,
  },
  {
    id: 'poi-zuckerhuetl',
    name: 'Zuckerhütl',
    altNames: ['Zuckerhuetl'],
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'peak',
    lat: 46.9639,
    lng: 11.1536,
    elevationM: 3507,
  },
  {
    id: 'poi-olperer',
    name: 'Olperer',
    region: 'Zillertal Alps',
    country: 'AT',
    kind: 'peak',
    lat: 47.0528,
    lng: 11.6592,
    elevationM: 3476,
  },
  {
    id: 'poi-hochfeiler',
    name: 'Hochfeiler',
    altNames: ['Gran Pilastro'],
    region: 'Zillertal Alps',
    country: 'AT/IT',
    kind: 'peak',
    lat: 46.9725,
    lng: 11.7278,
    elevationM: 3509,
  },
  {
    id: 'poi-grossvenediger',
    name: 'Großvenediger',
    altNames: ['Grossvenediger'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'peak',
    lat: 47.1092,
    lng: 12.3453,
    elevationM: 3657,
  },
  {
    id: 'poi-ortler',
    name: 'Ortler',
    altNames: ['Ortles'],
    region: 'Ortler Alps',
    country: 'IT',
    kind: 'peak',
    lat: 46.5092,
    lng: 10.545,
    elevationM: 3905,
  },
  {
    id: 'poi-piz-bernina',
    name: 'Piz Bernina',
    region: 'Bernina Range',
    country: 'CH',
    kind: 'peak',
    lat: 46.3822,
    lng: 9.9081,
    elevationM: 4049,
  },
  {
    id: 'poi-marmolada',
    name: 'Marmolada',
    altNames: ['Punta Penia'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'peak',
    lat: 46.4344,
    lng: 11.8514,
    elevationM: 3343,
  },
  {
    id: 'poi-triglav',
    name: 'Triglav',
    region: 'Julian Alps',
    country: 'SI',
    kind: 'peak',
    lat: 46.3789,
    lng: 13.8367,
    elevationM: 2864,
  },
  {
    id: 'poi-watzmann',
    name: 'Watzmann',
    altNames: ['Watzmann Mittelspitze'],
    region: 'Berchtesgaden Alps',
    country: 'DE',
    kind: 'peak',
    lat: 47.5544,
    lng: 12.9222,
    elevationM: 2713,
  },
  {
    id: 'poi-hochkoenig',
    name: 'Hochkönig',
    altNames: ['Hochkoenig'],
    region: 'Berchtesgaden Alps',
    country: 'AT',
    kind: 'peak',
    lat: 47.4208,
    lng: 13.0622,
    elevationM: 2941,
  },
  {
    id: 'poi-dachstein',
    name: 'Hoher Dachstein',
    altNames: ['Dachstein'],
    region: 'Dachstein',
    country: 'AT',
    kind: 'peak',
    lat: 47.4753,
    lng: 13.6056,
    elevationM: 2995,
  },
  {
    id: 'poi-habicht',
    name: 'Habicht',
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'peak',
    lat: 47.0439,
    lng: 11.2903,
    elevationM: 3277,
  },
  {
    id: 'poi-serles',
    name: 'Serles',
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'peak',
    lat: 47.1239,
    lng: 11.3811,
    elevationM: 2717,
  },
  {
    id: 'poi-patscherkofel',
    name: 'Patscherkofel',
    region: 'Innsbruck',
    country: 'AT',
    kind: 'peak',
    lat: 47.2089,
    lng: 11.4608,
    elevationM: 2246,
  },
  {
    id: 'poi-hafelekar',
    name: 'Hafelekarspitze',
    altNames: ['Hafelekar', 'Nordkette'],
    region: 'Karwendel',
    country: 'AT',
    kind: 'peak',
    lat: 47.3133,
    lng: 11.3842,
    elevationM: 2334,
  },
  {
    id: 'poi-hochiss',
    name: 'Hochiss',
    region: 'Rofan',
    country: 'AT',
    kind: 'peak',
    lat: 47.4572,
    lng: 11.77,
    elevationM: 2299,
  },
  {
    id: 'poi-rofanspitze',
    name: 'Rofanspitze',
    region: 'Rofan',
    country: 'AT',
    kind: 'peak',
    lat: 47.4494,
    lng: 11.7928,
    elevationM: 2259,
  },
  {
    id: 'poi-hochvogel',
    name: 'Hochvogel',
    region: 'Allgäu Alps',
    country: 'DE/AT',
    kind: 'peak',
    lat: 47.3792,
    lng: 10.435,
    elevationM: 2592,
  },
  {
    id: 'poi-saentis',
    name: 'Säntis',
    altNames: ['Saentis'],
    region: 'Appenzell Alps',
    country: 'CH',
    kind: 'peak',
    lat: 47.2494,
    lng: 9.3433,
    elevationM: 2502,
  },
  {
    id: 'poi-piz-buin',
    name: 'Piz Buin',
    region: 'Silvretta',
    country: 'AT/CH',
    kind: 'peak',
    lat: 46.8442,
    lng: 10.1186,
    elevationM: 3312,
  },
  {
    id: 'poi-toedi',
    name: 'Tödi',
    altNames: ['Toedi', 'Piz Russein'],
    region: 'Glarus Alps',
    country: 'CH',
    kind: 'peak',
    lat: 46.8111,
    lng: 8.9147,
    elevationM: 3614,
  },
  {
    id: 'poi-weisshorn',
    name: 'Weisshorn',
    region: 'Valais',
    country: 'CH',
    kind: 'peak',
    lat: 46.1014,
    lng: 7.7161,
    elevationM: 4506,
  },
  {
    id: 'poi-monte-rosa',
    name: 'Monte Rosa',
    altNames: ['Dufourspitze'],
    region: 'Valais',
    country: 'CH/IT',
    kind: 'peak',
    lat: 45.9369,
    lng: 7.8667,
    elevationM: 4634,
  },
  {
    id: 'poi-dufourspitze',
    name: 'Dufourspitze',
    altNames: ['Punta Dufour'],
    region: 'Monte Rosa',
    country: 'CH',
    kind: 'peak',
    lat: 45.9369,
    lng: 7.8669,
    elevationM: 4634,
  },
  {
    id: 'poi-dom',
    name: 'Dom',
    altNames: ['Dom des Mischabel'],
    region: 'Valais',
    country: 'CH',
    kind: 'peak',
    lat: 46.0939,
    lng: 7.8589,
    elevationM: 4545,
  },
  {
    id: 'poi-breithorn',
    name: 'Breithorn',
    region: 'Valais',
    country: 'CH/IT',
    kind: 'peak',
    lat: 45.9411,
    lng: 7.7475,
    elevationM: 4164,
  },
  {
    id: 'poi-finsteraarhorn',
    name: 'Finsteraarhorn',
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'peak',
    lat: 46.5372,
    lng: 8.1261,
    elevationM: 4274,
  },
  {
    id: 'poi-titlis',
    name: 'Titlis',
    region: 'Uri Alps',
    country: 'CH',
    kind: 'peak',
    lat: 46.7722,
    lng: 8.4378,
    elevationM: 3238,
  },
  {
    id: 'poi-aiguille-du-midi',
    name: 'Aiguille du Midi',
    region: 'Mont Blanc Massif',
    country: 'FR',
    kind: 'peak',
    lat: 45.8788,
    lng: 6.8874,
    elevationM: 3842,
  },
  {
    id: 'poi-gran-paradiso',
    name: 'Gran Paradiso',
    region: 'Aosta Valley',
    country: 'IT',
    kind: 'peak',
    lat: 45.5186,
    lng: 7.2667,
    elevationM: 4061,
  },
  {
    id: 'poi-barre-des-ecrins',
    name: 'Barre des Écrins',
    altNames: ['Barre des Ecrins'],
    region: 'Écrins',
    country: 'FR',
    kind: 'peak',
    lat: 44.9225,
    lng: 6.3597,
    elevationM: 4102,
  },
  {
    id: 'poi-drei-zinnen',
    name: 'Drei Zinnen',
    altNames: ['Tre Cime di Lavaredo', 'Große Zinne'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'peak',
    lat: 46.6186,
    lng: 12.3028,
    elevationM: 2999,
  },
  {
    id: 'poi-tofana',
    name: 'Tofana di Mezzo',
    altNames: ['Tofane'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'peak',
    lat: 46.5511,
    lng: 12.0653,
    elevationM: 3244,
  },
  {
    id: 'poi-piz-boe',
    name: 'Piz Boè',
    altNames: ['Piz Boe', 'Sella'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'peak',
    lat: 46.5089,
    lng: 11.8278,
    elevationM: 3152,
  },
  {
    id: 'poi-weisskugel',
    name: 'Weißkugel',
    altNames: ['Weisskugel', 'Palla Bianca'],
    region: 'Ötztal Alps',
    country: 'AT/IT',
    kind: 'peak',
    lat: 46.7981,
    lng: 10.7267,
    elevationM: 3739,
  },
  {
    id: 'poi-similaun',
    name: 'Similaun',
    region: 'Ötztal Alps',
    country: 'AT/IT',
    kind: 'peak',
    lat: 46.7636,
    lng: 10.8806,
    elevationM: 3606,
  },
  {
    id: 'poi-wiesbachhorn',
    name: 'Großes Wiesbachhorn',
    altNames: ['Wiesbachhorn'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'peak',
    lat: 47.1569,
    lng: 12.7547,
    elevationM: 3564,
  },
  {
    id: 'poi-birkkarspitze',
    name: 'Birkkarspitze',
    region: 'Karwendel',
    country: 'AT',
    kind: 'peak',
    lat: 47.4114,
    lng: 11.4378,
    elevationM: 2749,
  },
  {
    id: 'poi-alpspitze',
    name: 'Alpspitze',
    region: 'Wetterstein',
    country: 'DE',
    kind: 'peak',
    lat: 47.4294,
    lng: 11.0475,
    elevationM: 2628,
  },
  {
    id: 'poi-schrankogel',
    name: 'Schrankogel',
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'peak',
    lat: 47.0439,
    lng: 11.0989,
    elevationM: 3497,
  },

  // === Iconic Alpine Huts ===
  {
    id: 'poi-pfeishuette',
    name: 'Pfeishütte',
    altNames: ['Pfeishuette'],
    region: 'Karwendel',
    country: 'AT',
    kind: 'hut',
    lat: 47.33,
    lng: 11.42557,
    elevationM: 1922,
  },
  {
    id: 'poi-olpererhuette',
    name: 'Olpererhütte',
    altNames: ['Olpererhuette'],
    region: 'Zillertal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.04202,
    lng: 11.68836,
    elevationM: 2389,
  },
  {
    id: 'poi-berliner-huette',
    name: 'Berliner Hütte',
    altNames: ['Berliner Huette'],
    region: 'Zillertal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.0247,
    lng: 11.8128,
    elevationM: 2042,
  },
  {
    id: 'poi-muenchner-haus',
    name: 'Münchner Haus',
    altNames: ['Muenchner Haus'],
    region: 'Wetterstein',
    country: 'DE',
    kind: 'hut',
    lat: 47.4211,
    lng: 10.985,
    elevationM: 2959,
  },
  {
    id: 'poi-knorrhuette',
    name: 'Knorrhütte',
    altNames: ['Knorrhuette'],
    region: 'Wetterstein',
    country: 'DE',
    kind: 'hut',
    lat: 47.41001,
    lng: 11.01273,
    elevationM: 2052,
  },
  {
    id: 'poi-erfurter-huette',
    name: 'Erfurter Hütte',
    altNames: ['Erfurter Huette'],
    region: 'Rofan',
    country: 'AT',
    kind: 'hut',
    lat: 47.44163,
    lng: 11.76298,
    elevationM: 1831,
  },
  {
    id: 'poi-mauritzalm',
    name: 'Mauritzalm',
    region: 'Rofan',
    country: 'AT',
    kind: 'hut',
    lat: 47.445,
    lng: 11.7667,
    elevationM: 1840,
  },
  {
    id: 'poi-krefelder-huette',
    name: 'Krefelder Hütte',
    altNames: ['Krefelder Huette'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'hut',
    lat: 47.21192,
    lng: 12.6964,
    elevationM: 2295,
  },
  {
    id: 'poi-stuedlhuette',
    name: 'Stüdlhütte',
    altNames: ['Stuedlhuette'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'hut',
    lat: 47.05483,
    lng: 12.68109,
    elevationM: 2802,
  },
  {
    id: 'poi-erzherzog-johann-huette',
    name: 'Erzherzog-Johann-Hütte',
    altNames: ['Adlersruhe'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'hut',
    lat: 47.07004,
    lng: 12.70156,
    elevationM: 3454,
  },
  {
    id: 'poi-breslauer-huette',
    name: 'Breslauer Hütte',
    altNames: ['Breslauer Huette'],
    region: 'Ötztal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 46.86818,
    lng: 10.8793,
    elevationM: 2844,
  },
  {
    id: 'poi-vernagthuette',
    name: 'Vernagthütte',
    altNames: ['Vernagthuette'],
    region: 'Ötztal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 46.85365,
    lng: 10.82401,
    elevationM: 2755,
  },
  {
    id: 'poi-dresdner-huette',
    name: 'Dresdner Hütte',
    altNames: ['Dresdner Huette'],
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'hut',
    lat: 46.99807,
    lng: 11.13953,
    elevationM: 2308,
  },
  {
    id: 'poi-franz-senn-huette',
    name: 'Franz-Senn-Hütte',
    altNames: ['Franz Senn Huette'],
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.08513,
    lng: 11.16869,
    elevationM: 2147,
  },
  {
    id: 'poi-neue-regensburger-huette',
    name: 'Neue Regensburger Hütte',
    altNames: ['Regensburger Huette'],
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.05469,
    lng: 11.19832,
    elevationM: 2286,
  },
  {
    id: 'poi-hoernlihuette',
    name: 'Hörnlihütte',
    altNames: ['Hoernlihuette', 'Hornli Hut'],
    region: 'Valais',
    country: 'CH',
    kind: 'hut',
    lat: 45.9822,
    lng: 7.67701,
    elevationM: 3260,
  },
  {
    id: 'poi-monte-rosa-huette',
    name: 'Monte Rosa Hütte',
    altNames: ['Monte Rosa Huette'],
    region: 'Valais',
    country: 'CH',
    kind: 'hut',
    lat: 45.9569,
    lng: 7.8147,
    elevationM: 2883,
  },
  {
    id: 'poi-moenchsjochhuette',
    name: 'Mönchsjochhütte',
    altNames: ['Moenchsjochhuette'],
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'hut',
    lat: 46.5547,
    lng: 8.0056,
    elevationM: 3657,
  },
  {
    id: 'poi-refuge-du-gouter',
    name: 'Refuge du Goûter',
    altNames: ['Refuge du Gouter', 'Gouter Hut'],
    region: 'Mont Blanc Massif',
    country: 'FR',
    kind: 'hut',
    lat: 45.8508,
    lng: 6.8303,
    elevationM: 3835,
  },
  {
    id: 'poi-refuge-des-cosmiques',
    name: 'Refuge des Cosmiques',
    altNames: ['Cosmiques Hut'],
    region: 'Mont Blanc Massif',
    country: 'FR',
    kind: 'hut',
    lat: 45.87323,
    lng: 6.88558,
    elevationM: 3613,
  },
  {
    id: 'poi-capanna-margherita',
    name: 'Capanna Margherita',
    altNames: ['Margherita Hut'],
    region: 'Monte Rosa',
    country: 'IT',
    kind: 'hut',
    lat: 45.9272,
    lng: 7.8767,
    elevationM: 4554,
  },
  {
    id: 'poi-rifugio-nuvolau',
    name: 'Rifugio Nuvolau',
    region: 'Dolomites',
    country: 'IT',
    kind: 'hut',
    lat: 46.49524,
    lng: 12.04573,
    elevationM: 2575,
  },
  {
    id: 'poi-rifugio-lagazuoi',
    name: 'Rifugio Lagazuoi',
    region: 'Dolomites',
    country: 'IT',
    kind: 'hut',
    lat: 46.5275,
    lng: 12.0081,
    elevationM: 2752,
  },
  {
    id: 'poi-watzmannhaus',
    name: 'Watzmannhaus',
    region: 'Berchtesgaden Alps',
    country: 'DE',
    kind: 'hut',
    lat: 47.57125,
    lng: 12.93386,
    elevationM: 1930,
  },
  {
    id: 'poi-neue-prager-huette',
    name: 'Neue Prager Hütte',
    altNames: ['Prager Huette'],
    region: 'Hohe Tauern',
    country: 'AT',
    kind: 'hut',
    lat: 47.12312,
    lng: 12.39232,
    elevationM: 2796,
  },
  {
    id: 'poi-friesenberghaus',
    name: 'Friesenberghaus',
    region: 'Zillertal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.06765,
    lng: 11.70209,
    elevationM: 2498,
  },
  {
    id: 'poi-furtschaglhaus',
    name: 'Furtschaglhaus',
    region: 'Zillertal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.001,
    lng: 11.74734,
    elevationM: 2295,
  },
  {
    id: 'poi-brandenburger-haus',
    name: 'Brandenburger Haus',
    region: 'Ötztal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 46.84442,
    lng: 10.77801,
    elevationM: 3277,
  },
  {
    id: 'poi-taschachhaus',
    name: 'Taschachhaus',
    region: 'Ötztal Alps',
    country: 'AT',
    kind: 'hut',
    lat: 46.90962,
    lng: 10.81752,
    elevationM: 2434,
  },
  {
    id: 'poi-amberger-huette',
    name: 'Amberger Hütte',
    altNames: ['Amberger Huette'],
    region: 'Stubai Alps',
    country: 'AT',
    kind: 'hut',
    lat: 47.04223,
    lng: 11.07418,
    elevationM: 2136,
  },
  {
    id: 'poi-simonyhuette',
    name: 'Simonyhütte',
    altNames: ['Simonyhuette'],
    region: 'Dachstein',
    country: 'AT',
    kind: 'hut',
    lat: 47.50079,
    lng: 13.62382,
    elevationM: 2205,
  },
  {
    id: 'poi-coburger-huette',
    name: 'Coburger Hütte',
    altNames: ['Coburger Huette'],
    region: 'Mieming Chain',
    country: 'AT',
    kind: 'hut',
    lat: 47.35999,
    lng: 10.93352,
    elevationM: 1917,
  },
  {
    id: 'poi-hoellentalangerhuette',
    name: 'Höllentalangerhütte',
    altNames: ['Hoellentalangerhuette'],
    region: 'Wetterstein',
    country: 'DE',
    kind: 'hut',
    lat: 47.43795,
    lng: 11.02518,
    elevationM: 1387,
  },
  {
    id: 'poi-konkordiahuette',
    name: 'Konkordiahütte',
    altNames: ['Konkordiahuette'],
    region: 'Bernese Oberland',
    country: 'CH',
    kind: 'hut',
    lat: 46.5008,
    lng: 8.0536,
    elevationM: 2850,
  },
  {
    id: 'poi-rifugio-locatelli',
    name: 'Rifugio Locatelli',
    altNames: ['Dreizinnenhütte', 'Dreizinnenhuette'],
    region: 'Dolomites',
    country: 'IT',
    kind: 'hut',
    lat: 46.63693,
    lng: 12.31048,
    elevationM: 2405,
  },
];

/**
 * Lowercase, German umlaut/eszett-folded, diacritic-stripped text normalization
 * suitable for Alpine place & tour search.
 */
export function normalizeText(str: string): string {
  return str
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ä/g, 'a')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/æ/g, 'ae')
    .replace(/œ/g, 'oe')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-'’.,/()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

/**
 * Computes a fuzzy match score between query and target.
 * 0 = no match; higher = better:
 * exact (100) > prefix (85..95) > word-boundary (72..84) > substring (58..68)
 * > multi-token (50..64) > ordered subsequence (30..48) > typo-tolerant edit distance (18..42).
 */
export function fuzzyScore(query: string, target: string): number {
  const q = normalizeText(query);
  const t = normalizeText(target);
  if (!q || !t) return 0;

  if (q === t) return 100;

  if (t.startsWith(q)) {
    return 85 + Math.min(10, (q.length / t.length) * 10);
  }

  const words = t.split(' ');
  for (const w of words) {
    if (w.startsWith(q)) {
      return 74 + Math.min(10, (q.length / w.length) * 10);
    }
  }

  const subIdx = t.indexOf(q);
  if (subIdx !== -1) {
    const posBonus = subIdx === 0 ? 5 : 0;
    return 58 + posBonus + Math.min(8, (q.length / t.length) * 8);
  }

  // Multi-token match (all query words appear in target)
  const qWords = q.split(' ');
  if (qWords.length > 1) {
    let prefixHits = 0;
    let allFound = true;
    for (const qw of qWords) {
      if (words.some((tw) => tw.startsWith(qw))) {
        prefixHits++;
      } else if (!t.includes(qw)) {
        allFound = false;
        break;
      }
    }
    if (allFound) {
      return 52 + (prefixHits / qWords.length) * 12;
    }
  }

  // Ordered subsequence match
  let qi = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  let consecutive = 0;
  let prevIdx = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      if (firstMatch === -1) firstMatch = ti;
      if (ti === prevIdx + 1) consecutive++;
      prevIdx = ti;
      lastMatch = ti;
      qi++;
    }
  }
  if (qi === q.length && q.length >= 2) {
    const span = Math.max(1, lastMatch - firstMatch + 1);
    const compactness = q.length / span;
    const consecRatio = consecutive / Math.max(1, q.length - 1);
    // Reject overly scattered single-char coincidences on long targets
    if (compactness >= 0.4 || consecRatio >= 0.5) {
      return 30 + compactness * 10 + consecRatio * 8;
    }
  }

  // Typo-tolerant match (Levenshtein on full target or individual words/prefixes)
  if (q.length >= 3) {
    const maxDist = q.length >= 6 ? 2 : 1;
    let bestDist = levenshteinBounded(q, t, maxDist);
    for (const w of words) {
      const dFull = levenshteinBounded(q, w, maxDist);
      if (dFull < bestDist) bestDist = dFull;
      if (w.length > q.length) {
        const dPrefix = levenshteinBounded(q, w.slice(0, q.length), maxDist);
        if (dPrefix < bestDist) bestDist = dPrefix;
      }
    }
    if (bestDist <= maxDist) {
      return Math.max(18, 44 - bestDist * 12);
    }
  }

  return 0;
}

const KIND_LABELS: Record<'peak' | 'hut' | 'city', string> = {
  peak: 'Peak',
  hut: 'Hut',
  city: 'Town',
};

/**
 * Searches both saved tours and the curated Alps POI catalog,
 * returning unified suggestions sorted by descending relevance score.
 */
export function searchLocalPoisAndTours(
  query: string,
  tours: SavedTour[]
): SearchSuggestion[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const results: SearchSuggestion[] = [];

  for (const tour of tours) {
    const nameScore = fuzzyScore(trimmed, tour.name);
    const regionScore = tour.region ? fuzzyScore(trimmed, tour.region) * 0.82 : 0;
    const attrScore = tour.attributes.reduce(
      (best, attr) => Math.max(best, fuzzyScore(trimmed, attr) * 0.65),
      0
    );
    const score = Math.max(nameScore, regionScore, attrScore);
    if (score <= 0) continue;

    const firstWp = tour.waypoints[0];
    const maxElev = tour.waypoints.reduce(
      (mx, wp) => Math.max(mx, wp.elevation),
      0
    );
    const attrs = tour.attributes.join(', ');
    const subtitleParts = ['Tour'];
    if (tour.region) subtitleParts.push(tour.region);
    if (attrs) subtitleParts.push(attrs);

    results.push({
      id: `tour-${tour.id}`,
      name: tour.name,
      subtitle: subtitleParts.join(' · '),
      kind: 'tour',
      lat: firstWp?.lat,
      lng: firstWp?.lng,
      elevationM: maxElev > 0 ? Math.round(maxElev) : undefined,
      tourId: tour.id,
      score,
    });
  }

  for (const poi of ALPS_POIS) {
    let best = fuzzyScore(trimmed, poi.name);
    if (poi.altNames) {
      for (const alt of poi.altNames) {
        const altScore = fuzzyScore(trimmed, alt) * 0.98;
        if (altScore > best) best = altScore;
      }
    }
    const regionScore = fuzzyScore(trimmed, poi.region) * 0.72;
    if (regionScore > best) best = regionScore;

    if (best <= 0) continue;

    results.push({
      id: poi.id,
      name: poi.name,
      subtitle: `${KIND_LABELS[poi.kind]} · ${poi.region}, ${poi.country} · ${poi.elevationM} m`,
      kind: poi.kind,
      lat: poi.lat,
      lng: poi.lng,
      elevationM: poi.elevationM,
      score: best,
    });
  }

  results.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
    const elevDiff = (b.elevationM ?? 0) - (a.elevationM ?? 0);
    if (elevDiff !== 0) return elevDiff;
    return a.name.localeCompare(b.name);
  });

  return results;
}
