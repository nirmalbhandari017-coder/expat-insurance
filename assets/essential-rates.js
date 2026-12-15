/* Essential plan annual premiums (US$) per insured person — Regency 2026 rate sheets
   RFE-EH-SA-P-AL1-01052026 (EU / rest of world) and RFE-EH-SA-P-AL2-01052026
   (China, Hong Kong, Japan, Singapore).
   Index = age 0-80; ages 0-17 share one rate. Rates INCLUDE the 40% low-claims discount. */
(function () {
  var under18 = function (v) { var a = []; for (var i = 0; i < 18; i++) a.push(v); return a; };
  window.EPQ_ESS = {
    /* Pricing Areas 1 & 2 — Europe / Rest of World */
    rowRoW: under18(307.97).concat([
      392.45, 402.67, 416.98, 419.71, 422.43, 425.84, 428.57, 430.61, 434.02, 436.74,   // 18-27
      439.47, 442.19, 447.64, 487.84, 504.20, 518.50, 532.13, 543.71, 549.16, 554.61,   // 28-37
      560.75, 565.52, 588.68, 641.15, 647.28, 656.14, 669.76, 681.35, 689.52, 698.38,   // 38-47
      706.55, 729.04, 742.67, 865.99, 874.85, 883.70, 898.01, 925.95, 1206.66, 1220.97, // 48-57
      1235.28, 1263.21, 1302.73, 1548.70, 1572.54, 1600.48, 1628.41, 1731.30, 1909.81, 1965.68, // 58-67
      2021.55, 2078.10, 2190.52, 2409.42, 2650.36, 2915.40, 3206.94, 3527.63, 3880.40, 4268.44, // 68-77
      4695.28, 5164.82, 5681.29                                                          // 78-80
    ]),
    /* Pricing Area 3 — China, Hong Kong, Japan, Singapore */
    rowAsia: under18(566.88).concat([
      571.65, 577.10, 582.55, 602.31, 616.62, 630.93, 644.55, 658.86, 672.49, 700.42,   // 18-27
      729.04, 746.07, 754.93, 756.97, 774.01, 784.91, 796.49, 807.39, 818.98, 830.56,   // 28-37
      841.46, 855.77, 919.13, 936.85, 953.88, 981.82, 1009.75, 1066.30, 1094.24, 1122.18, // 38-47
      1150.79, 1178.73, 1265.26, 1291.15, 1347.02, 1358.60, 1398.12, 1515.99, 1543.93, 1600.48, // 48-57
      1628.41, 1683.60, 1965.68, 2078.10, 2133.97, 2190.52, 2247.08, 2527.79, 2624.54, 2696.08, // 58-67
      2752.63, 2808.50, 3723.55, 4096.08, 4505.70, 4956.27, 5451.90, 5997.08, 6596.80, 7256.47, // 68-77
      7982.12, 8780.33, 9658.37                                                          // 78-80
    ])
  };
  /* rateFor(area, age): returns the annual Essential premium for the given area (1|2|3) and age (0-80).
     Ages outside the range are clamped. */
  window.EPQ_ESS.rateFor = function (area, age) {
    var a = Math.min(Math.max(parseInt(age, 10) || 0, 0), 80);
    var table = (area === 3) ? window.EPQ_ESS.rowAsia : window.EPQ_ESS.rowRoW;
    return table[a];
  };
})();
