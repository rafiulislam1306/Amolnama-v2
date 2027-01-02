// src/core/constants.js

export const priorityItemSortOrder = [
    // Products
    'No. 1 Plan', 'Prime', 'Djuice', 'Skitto', 'Power Prime', 'Recycle SIM', 
    'eSIM Prepaid', 'eSIM Postpaid', 'eSIM Skitto',
    'Regular Replacement', 'Skitto Replacement', 'eSIM Replacement', 'Skitto eSIM Replacement',
    // Cards
    'GP 10 Tk Card', 'GP 20 Tk Card', 'GP 50 Tk Card', 'GP 100 Tk Card',
    // Services
    'Itemized Bill', 'MNP', 'Ownership Transfer', 'Recycle SIM Reissue', 'GP Shield',
    'Death TOF', 'FOC Regular', 'FOC Skitto', 'FOC eSIM', 'FOC Skitto eSIM', 
    'Govt. FOC', 'Corporate Replacement'
];

export const priorityInventorySortOrder = [
    'No. 1 Plan', 'Prime', 'Djuice', 'Skitto', 'Power Prime', 'Recycle SIM',
    'eSIM Prepaid', 'eSIM Postpaid', 'eSIM Skitto',
    'Regular Kit', 'Skitto Kit', 'eSIM Kit', 'eSIM Skitto Kit',
    'GP 10 Tk Card', 'GP 20 Tk Card', 'GP 50 Tk Card', 'GP 100 Tk Card'
];

export const defaultInventoryGroups = [
    'No. 1 Plan', 'Prime', 'Djuice', 'Skitto', 'Power Prime', 'Recycle SIM',
    'eSIM Prepaid', 'eSIM Postpaid', 'eSIM Skitto',
    'Regular Kit', 'Skitto Kit', 'eSIM Kit', 'eSIM Skitto Kit',
    'GP 10 Tk Card', 'GP 20 Tk Card', 'GP 50 Tk Card', 'GP 100 Tk Card'
];

export const defaultCatalog = {
    // New SIMs
    "sim_no1": { name: 'No. 1 Plan', display: 'No. 1 Plan', price: 497, cat: 'new-sim', trackAs: 'No. 1 Plan', isActive: true, order: 1 },
    "sim_prime": { name: 'Prime', display: 'Prime', price: 400, cat: 'new-sim', trackAs: 'Prime', isActive: true, order: 2 },
    "sim_djuice": { name: 'Djuice', display: 'Djuice', price: 400, cat: 'new-sim', trackAs: 'Djuice', isActive: true, order: 3 },
    "sim_skitto": { name: 'Skitto', display: 'Skitto', price: 400, cat: 'new-sim', trackAs: 'Skitto', isActive: true, order: 4 },
    "sim_power": { name: 'Power Prime', display: 'Power Prime', price: 1499, cat: 'new-sim', trackAs: 'Power Prime', isActive: true, order: 5 },
    "sim_recycle": { name: 'Recycle SIM', display: 'Recycle SIM', price: 400, cat: 'new-sim', trackAs: 'Recycle SIM', isActive: true, order: 6 },
    "sim_esim_pre": { name: 'eSIM Prepaid', display: 'eSIM Prepaid', price: 400, cat: 'new-sim', trackAs: 'eSIM Prepaid', isActive: true, order: 7 },
    "sim_esim_post": { name: 'eSIM Postpaid', display: 'eSIM Postpaid', price: 400, cat: 'new-sim', trackAs: 'eSIM Postpaid', isActive: true, order: 8 },
    "sim_esim_skitto": { name: 'eSIM Skitto', display: 'eSIM Skitto', price: 400, cat: 'new-sim', trackAs: 'eSIM Skitto', isActive: true, order: 9 },

    // Paid Replacements
    "rep_regular": { name: 'Regular Replacement', display: 'Regular', price: 400, cat: 'paid-rep', trackAs: 'Regular Kit', isActive: true, order: 10 },
    "rep_skitto": { name: 'Skitto Replacement', display: 'Skitto', price: 400, cat: 'paid-rep', trackAs: 'Skitto Kit', isActive: true, order: 11 },
    "rep_esim": { name: 'eSIM Replacement', display: 'eSIM', price: 349, cat: 'paid-rep', trackAs: 'eSIM Prepaid', isActive: true, order: 12 },
    "rep_skitto_esim": { name: 'Skitto eSIM Replacement', display: 'Skitto eSIM', price: 349, cat: 'paid-rep', trackAs: 'eSIM Skitto', isActive: true, order: 13 },

    // FOCs (Available to standard agents)
    "foc_regular": { name: 'FOC Regular', display: 'Regular', price: 0, cat: 'foc', trackAs: 'Regular Kit', isActive: true, order: 14 },
    "foc_skitto": { name: 'FOC Skitto', display: 'Skitto', price: 0, cat: 'foc', trackAs: 'Skitto Kit', isActive: true, order: 15 },
    "foc_esim": { name: 'FOC eSIM', display: 'eSIM', price: 0, cat: 'foc', trackAs: 'eSIM Prepaid', isActive: true, order: 16 },
    "foc_skitto_esim": { name: 'FOC Skitto eSIM', display: 'Skitto eSIM', price: 0, cat: 'foc', trackAs: 'eSIM Skitto', isActive: true, order: 17 },
    "foc_corp": { name: 'Corporate Replacement', display: 'Corporate Replacement', price: 0, cat: 'free-action', trackAs: 'Regular Kit', isActive: true, order: 18 },

    // Services
    "srv_recycle": { name: 'Recycle SIM Reissue', display: 'Recycle SIM Reissue', price: 115, cat: 'service', trackAs: '', isActive: true, order: 19 },
    "srv_itemized": { name: 'Itemized Bill', display: 'Itemized Bill', price: 230, cat: 'service', trackAs: '', isActive: true, order: 20 },
    "srv_owner": { name: 'Ownership Transfer', display: 'Ownership Transfer', price: 115, cat: 'service', trackAs: '', isActive: true, order: 21 },
    "srv_mnp": { name: 'MNP', display: 'MNP', price: 457.50, cat: 'service', trackAs: '', isActive: true, order: 22 },
    // GP Shield auto-counts as 51 taka Powerload (ERS); see utils/gp-shield.js.
    "srv_gp_shield": { name: 'GP Shield', display: 'GP Shield', price: 51, cat: 'service', trackAs: '', isActive: true, order: 29 },

    // Cards
    "card_10": { name: 'GP 10 Tk Card', display: 'GP 10 Tk Card', price: 10, cat: 'cards', trackAs: 'GP 10 Tk Card', isActive: true, order: 23 },
    "card_20": { name: 'GP 20 Tk Card', display: 'GP 20 Tk Card', price: 20, cat: 'cards', trackAs: 'GP 20 Tk Card', isActive: true, order: 24 },
    "card_50": { name: 'GP 50 Tk Card', display: 'GP 50 Tk Card', price: 50, cat: 'cards', trackAs: 'GP 50 Tk Card', isActive: true, order: 25 },
    "card_100": { name: 'GP 100 Tk Card', display: 'GP 100 Tk Card', price: 100, cat: 'cards', trackAs: 'GP 100 Tk Card', isActive: true, order: 26 },

    // MANAGER ONLY ACTIONS (Locked)
    "foc_govt": { name: 'Govt. FOC', display: 'Govt. FOC', price: 0, cat: 'free-action', trackAs: 'Regular Kit', isActive: true, order: 27, managerOnly: true },
    "foc_death": { name: 'Death TOF', display: 'Death TOF', price: 0, cat: 'free-action', trackAs: 'Regular Kit', isActive: true, order: 28, managerOnly: true }
};

// Exact device models from the Sheet Items registry (TEST audit,
// 2027-01-02): Handset 149 + Device 2 + Alo 6 = 157. Names are
// copied exactly, including spelling and spacing. New models added
// through Stock In are kept separately (see device-models.js) and
// merged into the entry lists; Catalog / Inventory Groups may
// still add names dynamically.
export const DEVICE_MODEL_GROUPS = [
    {
        label: 'Handset',
        models: [
            'GDL CURVY 1',
            'GDL CLASSIC',
            'GDL G2',
            'GDL G37',
            'GDL 303',
            'GDL LEADER',
            'GDL Bay 1',
            'GDL G403',
            'GDL G405',
            'GDL G 9',
            'GDL G Plus',
            'GDL G601 Plus',
            'GDL G7',
            'GDL G703',
            'GDL G88',
            'GDL G801',
            'GDL G904',
            'GDL COOL',
            'GDL Hot',
            'GDL Lean',
            'GDL Switch',
            'GDL VICTOR',
            'GDL Power',
            'GDL G 301',
            'BENCO GB112',
            'BENCO GB114',
            'BENCO GB115',
            'BENCO C27',
            'BENCO P32',
            'BENCO GB222',
            'BENCO E5B',
            'BENCO C1',
            'BENCO E12',
            'LAVA A3 TORCH',
            'LAVA A1 2025',
            'LAVA A3 VIBE',
            'Symphony A30',
            'Symphony A20',
            'Symphony BL 125',
            'Symphony BL 103',
            'Symphony HERO 30',
            'Symphony HERO 20',
            'Symphony D 43',
            'Symphony D 44',
            'Symphony D 90',
            'Symphony Fire 60',
            'Symphony L137',
            'Symphony L256',
            'Symphony L290',
            'Symphony T94',
            'Symphony S75',
            'Symphony Max-30 3/64',
            'Symphony Inova-40 8/128',
            'Symphony Helio-45 6/128',
            'Symphony Max-60 4/64',
            'Symphony Helio-20',
            'Symphony Z-42',
            'REDMI A5 4/64',
            'REDMI A5 6/128',
            'REDMI A7 Pro 4/64',
            'REDMI 15C 4/128',
            'REDMI 15C 6/128',
            'REDMI 15C 8/256',
            'REDMI 15 6/128',
            'REDMI NOTE 15 6/128',
            'REDMI NOTE 15 8/256',
            'REDMI NOTE 15 5G 8/256',
            'ITEL 5617',
            'ITEL 2032',
            'ITEL 2171',
            'ITEL MAGIC 4',
            'ITEL 5200',
            'ITEL 5032',
            'ITEL P112',
            'ITEL P700',
            'ITEL 2165',
            'ITEL 2166',
            'ITEL 2161C',
            'ITEL 5031',
            'ITEL 5361',
            'ITEL P450',
            'ITEL 2210',
            'ITEL A100C 2/64',
            'ITEL A100C 3/64',
            'ITEL A100C 3/128',
            'ITEL A100C 4/64',
            'ITEL A200 4/64',
            'ITEL A200 4/128',
            'ITEL A200+',
            'HONOR X6B 6/128',
            'HONOR X5C 4/64',
            'HONOR X5B PLUS 4/128',
            'HONOR X6C 6/128',
            'HONOR X7D 8/256',
            'HONER 6C 6/256',
            'HONER 5C PLUS 4/128',
            'TECNO CURV POVA 8/256',
            'TECNO CAMON 8/128',
            'TECNO SPARK GO 3 4/128',
            'TECNO SPARK GO 3 4/64',
            'TECNO 40 5G  4/128',
            'TECNO SPARK 40 6 /128',
            'INFINIX 60I 6/128',
            'INFINIX SMART 10 3/64',
            'INFINX SMART 10 PLUS 4/128',
            'INFINX SMART 20 4/64 TAITANIUM',
            'REALME C71 6/128',
            'REALME C85 PRO 6/128',
            'REALME NOTE 70 4/128',
            'REALME NOTE 70 4/64',
            'Proton z4g',
            'Nubia A (36)',
            'Nubia A (56)',
            'Nubia A (76)',
            'Symphony B80',
            'Symphony D89',
            'Symphony B100',
            'Symphony L152',
            'Symphony B101',
            'Symphony Fire 30',
            'Symphony Hero 30 Mini',
            'Nokia 3210',
            'Nokia 150',
            'Nokia 130 Music',
            'Nokia 130 Music HMD',
            'Nokia 108',
            'Nokia 105',
            'Nokia 225',
            'Nokia 110 Power',
            'Motorolla A 300',
            'Nokia 101',
            'Nokia Xtra X1',
            'Motorolla A 10e',
            'ITEL P451L',
            'ITEL P500',
            'GDL Ultra',
            'GDL G606',
            'Nokia Xtra X20',
            'TECNO SPARK 50C 6/64',
            'Symphony A 21',
            'Symphony A 40',
            'Symphony BL 132',
            'Symphony L153',
            'Symphony S 72',
            'Nokia X30',
            'GDL G903',
            'GDL Super',
            'GDL G301 Plus',
            'Proton Glory i20',
        ]
    },
    {
        label: 'Device',
        models: [
            'Modem',
            'Pocket Router',
        ]
    },
    {
        label: 'Alo',
        models: [
            'Alo CC Camera',
            'Alo Vehicle Tracker',
            'Alo Vehicle Tracker Pro',
            'Alo Vehicle Tracker OBD',
            'Alo Gas Detector',
            'Alo Remote Switch',
        ]
    },
];
export const DEVICE_MODELS = DEVICE_MODEL_GROUPS.flatMap(g => g.models);

export const STOCK_IN_ITEMS = [
    'ERS', 'No. 1 Plan', 'Prime', 'Djuice', 'Skitto', 'Power Prime',
    'Recycle SIM', 'eSIM Prepaid', 'eSIM Postpaid', 'eSIM Skitto',
    'Nishchinto Basic', 'Pair SIM', 'Normal Kit', 'Skitto Kit',
    'eSIM Kit', 'eSIM Skitto Kit',
    'GP 10 Tk Card', 'GP 20 Tk Card', 'GP 50 Tk Card', 'GP 100 Tk Card',
    ...DEVICE_MODELS
];
