/* ARIEN product guide: home batteries and hybrid inverters fitted by UK installers, for the Ask box.
 * Facts come from each maker's pages (and the sources named), checked 2 Dec 2026. No product prices: only the
 * neutral cost ranges below. Alphabetical in use; ARIEN does not recommend one brand over another.
 * Refresh by re-checking each URL; keep `checked` up to date. Browser: window.ArienProducts. Node: module.exports. */
(function (root) {
  'use strict';
  const P = {
    checked: '2026-12-02', checkedLabel: 'December 2026',
    cost: { text: 'from about £1,500 to £10,000, and around £4,600 for a 5 kWh system', source: 'Energy Saving Trust', date: 'page undated, checked December 2026', url: 'https://energysavingtrust.org.uk/advice/solar-panel-battery-storage/' },
    costAlt: { text: 'from less than £2,000 up to £10,000', source: 'Which?', date: 'October 2026', url: 'https://www.which.co.uk/reviews/solar-panels/article/solar-panels/solar-panel-battery-storage-a2AfJ0s5tCyT' },
    installer: { text: 'Get at least three quotes from MCS-certified installers.', source: 'Energy Saving Trust', url: 'https://energysavingtrust.org.uk/advice/solar-panel-battery-storage/' },
    // type: hybrid = battery and the panels' inverter in one system; integrated = battery with its own built-in inverter;
    // ac-coupled = battery with its own inverter, added beside the panels' inverter (good for adding to an existing system)
    brands: [
      { brand: 'AlphaESS', products: 'SMILE-G3 S5 (hybrid) or B5 (add-on)', type: 'hybrid', capacity_options: [8.2, 10.1], modular: true, sizes: '8.2 or 10.1 kWh modules, up to 6', inverter: '5 kW', warranty: '5-year product, 10-year battery performance (global page)', backup: 'off-grid mode mentioned', url: 'https://alphaess.com/smile-g3-3-6kw-5kw-residential-energy-storage-system', caveat: 'UK warranty terms not confirmed' },
      { brand: 'Enphase', products: 'IQ Battery 5P', type: 'ac-coupled', capacity_options: [5], modular: true, sizes: '5.0 kWh usable per battery; more can be added', inverter: 'built-in microinverters, 3.2 kVA per battery', warranty: '15 years or 6,000 cycles', backup: '', url: 'https://enphase.com/en-gb/homeowners/home-solar-batteries' },
      { brand: 'Fox ESS', products: 'EP5, EP11 batteries with Fox hybrid inverters', type: 'hybrid', capacity_options: [5.18, 10.36], modular: true, sizes: '5.18 or 10.36 kWh, up to 4 in parallel', inverter: '', warranty: '5 years, plus up to 5 more if registered and online', backup: '', url: 'https://uk.fox-ess.com/?p=6583', caveat: 'capacities are nominal; inverter sizes not confirmed' },
      { brand: 'GivEnergy', products: 'All in One 2 (MPPT unit makes it a hybrid)', type: 'ac-coupled', capacity_options: [13.5, 27, 40.5], sizes: '13.5 kWh, up to 40.5 kWh with expansions', inverter: '6 to 12 kW', warranty: '15 years', backup: 'whole-house with Gateway 2', url: 'https://givenergy.com/all-in-one/' },
      { brand: 'Huawei', products: 'LUNA2000-S1 with SUN2000 inverters', type: 'hybrid', capacity_options: [5, 7, 10, 12, 14, 15, 17, 19, 21], sizes: '5 to 21 kWh from 5 and 7 kWh packs', inverter: '', warranty: 'up to 15 years (separate warranty letter)', backup: '', url: 'https://solar.huawei.com/en/products/LUNA2000-7-14-21-S1/', caveat: 'from the global page; UK inverter sizes not confirmed' },
      { brand: 'myenergi', products: 'libbi', type: 'integrated', capacity_options: [5, 10, 15, 20], sizes: '5, 10, 15 or 20 kWh', inverter: '3.68 kW (5 kWh) or 5 kW', warranty: '10 years on battery and inverter', backup: 'can keep essentials running in a power cut', url: 'https://www.myenergi.com/libbi-battery-storage/' },
      { brand: 'Sigenergy', products: 'SigenStor', type: 'hybrid', capacity_options: [6.02, 9.04], modular: true, sizes: '6.02 or 9.04 kWh modules, 1 to 6', inverter: '3 to 12 kW single-phase', warranty: '10 years (5 if not kept online)', backup: 'with the Sigen Backup Switch', url: 'https://www.sigenergy.com/en/products/sigenstor/spec', caveat: 'warranty from a European document' },
      { brand: 'SolarEdge', products: 'Home Battery 400V with Home Hub inverter', type: 'hybrid', capacity_options: [9.7, 19.4, 29.1], sizes: '9.7 kWh usable, up to 3', inverter: 'Home Hub 3 to 10 kW', warranty: '10 years', backup: 'with the Home Backup Interface', url: 'https://marketing.solaredge.com/en-gb/solaredge-home-battery-uk-information-22', caveat: 'usable size and warranty from a datasheet copy' },
      { brand: 'SolaX', products: 'Hybrid G4 inverters with T-BAT HS batteries', type: 'hybrid', capacity_options: [7.37, 11.06, 14.75], modular: true, sizes: '7.4 to 47.9 kWh in 3.6 kWh steps', inverter: '4 to 15 kW three-phase', warranty: 'inverter 5 years (+5 parts)', backup: 'yes (EPS)', url: 'https://uk.solaxpower.com/residential-batteries.html', caveat: 'single-phase sizes and battery warranty not confirmed' },
      { brand: 'Tesla', products: 'Powerwall 3', type: 'integrated', capacity_options: [13.5, 27, 40.5], sizes: '13.5 kWh, expandable', inverter: 'built in, 11.04 kW', warranty: '10 years (must stay online)', backup: 'with Backup Gateway 2', url: 'https://energylibrary.tesla.com/docs/Public/EnergyStorage/Powerwall/3/Datasheet/en-uk/Powerwall-3-Datasheet-EN.pdf' }
    ]
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = P;
  else root.ArienProducts = P;
})(typeof window !== 'undefined' ? window : globalThis);
