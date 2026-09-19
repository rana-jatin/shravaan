/**
 * Indian cities and towns, by the names people say — offline.
 *
 * WHY A TABLE AND NOT THE GEOCODER. The weather tool reaches Open-Meteo to
 * find a place, which is a network hop out of the country and opt-in for that
 * reason. The panchang has no other network dependency at all: the Sun and the
 * Moon are arithmetic. Sending "which city is Amma in" abroad to learn a
 * sunrise would add a residency question to a feature that has none, so the
 * panchang asks this table instead and answers "Indian cities and towns only"
 * for anything else.
 *
 * WHICH PLACES. Every state and union-territory capital, every city of about a
 * million, and the towns people keep a calendar FOR — pilgrimage and gurdwara
 * and tirtha towns, where "what time is sunrise here" is asked by exactly the
 * people this product is for. Missing a town is a spoken "I don't have that
 * one", which the model can recover from by asking for the nearest city.
 *
 * PRECISION. City centres to about a kilometre or two. A tenth of a degree of
 * longitude moves sunrise by under half a minute, and the almanac speaks to the
 * minute, so this is well inside what can be heard. The six cities the golden
 * tests are pinned to carry exactly the coordinates those tests use.
 *
 * A NAME IS MATCHED WHOLE, never as a substring — "New Bombay" must not become
 * Mumbai — and two places sharing a spelling skeleton come back as ambiguous
 * rather than as a guess. The one that has happened: Amravati (Maharashtra)
 * and Amaravati (Andhra Pradesh) are 600 km apart and one letter different.
 */

import type { Place } from "./panchang/astro.ts";
import { nameSkeleton, normaliseName } from "./spelling.ts";

/**
 * Renamed Indian cities, old name → the one the geocoder indexes.
 *
 * ⚠ THIS TABLE IS NOT A CONVENIENCE. It was added after a live call returned
 * weather for ALLĀHĀBĀD, RAZAVI KHORASAN, IRAN when asked for "Allahabad" —
 * confidently, with a plausible temperature, and with nothing in the response to
 * suggest it was the wrong continent. Open-Meteo's index carries only the current
 * name, and its global ranking for "Allahabad" is ten Iranian villages deep with
 * no Indian hit at all, so no amount of country biasing reaches Prayagraj.
 *
 * The users this product is for are exactly the ones who say the old names. An
 * elderly caller in Prayagraj has said "Allahabad" their whole life. Getting
 * Iranian weather for it is the worst failure shape this file has: not an error
 * the model can narrate, but a fluent, wrong answer nobody can detect.
 *
 * Lowercased keys; matched on the whole trimmed string, never a substring —
 * "New Bombay" must not silently become "New Mumbai".
 *
 * Moved here from tools/weather.ts, which still reads it, so that the panchang's
 * offline table and the geocoder agree on what an old name means.
 */
export const PLACE_ALIASES: Record<string, string> = {
  allahabad: "Prayagraj",
  bombay: "Mumbai",
  calcutta: "Kolkata",
  madras: "Chennai",
  bangalore: "Bengaluru",
  mysore: "Mysuru",
  poona: "Pune",
  gurgaon: "Gurugram",
  baroda: "Vadodara",
  trivandrum: "Thiruvananthapuram",
  cochin: "Kochi",
  calicut: "Kozhikode",
  simla: "Shimla",
  benares: "Varanasi",
  banaras: "Varanasi",
  pondicherry: "Puducherry",
  panjim: "Panaji",
  cawnpore: "Kanpur",
  jubbulpore: "Jabalpur",
  waltair: "Visakhapatnam",
};

export type IndianPlace = Place & {
  name: string;
  state: string;
  /** Other names for the same place, beyond the renames above. */
  aliases: readonly string[];
};

const IST = "Asia/Kolkata";

function p(
  name: string,
  state: string,
  latitude: number,
  longitude: number,
  aliases: readonly string[] = [],
): IndianPlace {
  return { name, state, latitude, longitude, timezone: IST, aliases };
}

export const INDIAN_PLACES: readonly IndianPlace[] = [
  // ─── Pinned to the golden tests in ai/test/panchang.test.ts ───
  p("Delhi", "Delhi", 28.635556, 77.224444, ["New Delhi", "Dilli"]),
  p("Chennai", "Tamil Nadu", 13.087778, 80.278333),
  p("Kochi", "Kerala", 9.939722, 76.26, ["Ernakulam"]),
  p("Kolkata", "West Bengal", 22.5697, 88.3697, ["Kolkatta"]),
  p("Bhubaneswar", "Odisha", 20.2724, 85.8338),
  p("Amritsar", "Punjab", 31.634, 74.8723),

  // ─── State and union-territory capitals ───
  p("Agartala", "Tripura", 23.8315, 91.2868),
  p("Aizawl", "Mizoram", 23.7271, 92.7176),
  p("Amaravati", "Andhra Pradesh", 16.5131, 80.5165),
  p("Bengaluru", "Karnataka", 12.9716, 77.5946),
  p("Bhopal", "Madhya Pradesh", 23.2599, 77.4126),
  p("Chandigarh", "Chandigarh", 30.7333, 76.7794),
  p("Dehradun", "Uttarakhand", 30.3165, 78.0322),
  p("Gandhinagar", "Gujarat", 23.2156, 72.6369),
  p("Gangtok", "Sikkim", 27.3389, 88.6065),
  p("Guwahati", "Assam", 26.1445, 91.7362, ["Gauhati", "Dispur"]),
  p("Hyderabad", "Telangana", 17.385, 78.4867, ["Secunderabad"]),
  p("Imphal", "Manipur", 24.817, 93.9368),
  p("Itanagar", "Arunachal Pradesh", 27.0844, 93.6053),
  p("Jaipur", "Rajasthan", 26.9124, 75.7873),
  p("Jammu", "Jammu and Kashmir", 32.7266, 74.857),
  p("Kavaratti", "Lakshadweep", 10.5669, 72.642),
  p("Kohima", "Nagaland", 25.6751, 94.1086),
  p("Leh", "Ladakh", 34.1526, 77.5771),
  p("Lucknow", "Uttar Pradesh", 26.8467, 80.9462),
  p("Mumbai", "Maharashtra", 19.076, 72.8777, ["Bambai"]),
  p("Panaji", "Goa", 15.4909, 73.8278),
  p("Patna", "Bihar", 25.5941, 85.1376, ["Patna Sahib"]),
  p("Puducherry", "Puducherry", 11.9416, 79.8083),
  p("Raipur", "Chhattisgarh", 21.2514, 81.6296),
  p("Ranchi", "Jharkhand", 23.3441, 85.3096),
  p("Shillong", "Meghalaya", 25.5788, 91.8933),
  p("Shimla", "Himachal Pradesh", 31.1048, 77.1734),
  p("Silvassa", "Dadra and Nagar Haveli and Daman and Diu", 20.2766, 73.0083),
  p("Daman", "Dadra and Nagar Haveli and Daman and Diu", 20.3974, 72.8328),
  p("Sri Vijaya Puram", "Andaman and Nicobar Islands", 11.6234, 92.7265, ["Port Blair"]),
  p("Srinagar", "Jammu and Kashmir", 34.0837, 74.7973),
  p("Thiruvananthapuram", "Kerala", 8.5241, 76.9366),

  // ─── Large cities ───
  p("Agra", "Uttar Pradesh", 27.1767, 78.0081),
  p("Ahmedabad", "Gujarat", 23.0225, 72.5714, ["Amdavad"]),
  p("Ajmer", "Rajasthan", 26.4499, 74.6399),
  p("Aligarh", "Uttar Pradesh", 27.8974, 78.088),
  p("Amravati", "Maharashtra", 20.9374, 77.7796),
  p("Asansol", "West Bengal", 23.6739, 86.9524),
  p("Bareilly", "Uttar Pradesh", 28.367, 79.4304),
  p("Belagavi", "Karnataka", 15.8497, 74.4977, ["Belgaum"]),
  p("Bhavnagar", "Gujarat", 21.7645, 72.1519),
  p("Bhilai", "Chhattisgarh", 21.1938, 81.3509),
  p("Bikaner", "Rajasthan", 28.0229, 73.3119),
  p("Bokaro", "Jharkhand", 23.6693, 86.1511),
  p("Chhatrapati Sambhajinagar", "Maharashtra", 19.8762, 75.3433, ["Aurangabad"]),
  p("Coimbatore", "Tamil Nadu", 11.0168, 76.9558, ["Kovai"]),
  p("Cuttack", "Odisha", 20.4625, 85.883),
  p("Dhanbad", "Jharkhand", 23.7957, 86.4304),
  p("Durgapur", "West Bengal", 23.5204, 87.3119),
  p("Faridabad", "Haryana", 28.4089, 77.3178),
  p("Ghaziabad", "Uttar Pradesh", 28.6692, 77.4538),
  p("Gorakhpur", "Uttar Pradesh", 26.7606, 83.3732),
  p("Guntur", "Andhra Pradesh", 16.3067, 80.4365),
  p("Gurugram", "Haryana", 28.4595, 77.0266),
  p("Gwalior", "Madhya Pradesh", 26.2183, 78.1828),
  p("Howrah", "West Bengal", 22.5958, 88.2636),
  p("Hubballi", "Karnataka", 15.3647, 75.124, ["Hubli", "Dharwad"]),
  p("Indore", "Madhya Pradesh", 22.7196, 75.8577),
  p("Jabalpur", "Madhya Pradesh", 23.1815, 79.9864),
  p("Jalandhar", "Punjab", 31.326, 75.5762),
  p("Jamnagar", "Gujarat", 22.4707, 70.0577),
  p("Jamshedpur", "Jharkhand", 22.8046, 86.2029, ["Tatanagar"]),
  p("Jhansi", "Uttar Pradesh", 25.4484, 78.5685),
  p("Jodhpur", "Rajasthan", 26.2389, 73.0243),
  p("Kalaburagi", "Karnataka", 17.3297, 76.8343, ["Gulbarga"]),
  p("Kanpur", "Uttar Pradesh", 26.4499, 80.3319),
  p("Kolhapur", "Maharashtra", 16.705, 74.2433),
  p("Kota", "Rajasthan", 25.2138, 75.8648),
  p("Kozhikode", "Kerala", 11.2588, 75.7804),
  p("Ludhiana", "Punjab", 30.901, 75.8573),
  p("Madurai", "Tamil Nadu", 9.9252, 78.1198),
  p("Mangaluru", "Karnataka", 12.9141, 74.856, ["Mangalore"]),
  p("Meerut", "Uttar Pradesh", 28.9845, 77.7064),
  p("Moradabad", "Uttar Pradesh", 28.8386, 78.7733),
  p("Mysuru", "Karnataka", 12.2958, 76.6394),
  p("Nagpur", "Maharashtra", 21.1458, 79.0882),
  p("Nashik", "Maharashtra", 19.9975, 73.7898, ["Nasik"]),
  p("Navi Mumbai", "Maharashtra", 19.033, 73.0297),
  p("Nellore", "Andhra Pradesh", 14.4426, 79.9865),
  p("Noida", "Uttar Pradesh", 28.5355, 77.391),
  p("Prayagraj", "Uttar Pradesh", 25.4358, 81.8463, ["Prayag"]),
  p("Pune", "Maharashtra", 18.5204, 73.8567),
  p("Rajkot", "Gujarat", 22.3039, 70.8022),
  p("Rourkela", "Odisha", 22.2604, 84.8536),
  p("Salem", "Tamil Nadu", 11.6643, 78.146),
  p("Siliguri", "West Bengal", 26.7271, 88.3953),
  p("Solapur", "Maharashtra", 17.6599, 75.9064),
  p("Surat", "Gujarat", 21.1702, 72.8311),
  p("Thane", "Maharashtra", 19.2183, 72.9781),
  p("Thrissur", "Kerala", 10.5276, 76.2144, ["Trichur"]),
  p("Tiruchirappalli", "Tamil Nadu", 10.7905, 78.7047, ["Trichy"]),
  p("Udaipur", "Rajasthan", 24.5854, 73.7125),
  p("Vadodara", "Gujarat", 22.3072, 73.1812),
  p("Varanasi", "Uttar Pradesh", 25.3176, 82.9739, ["Kashi"]),
  p("Vijayawada", "Andhra Pradesh", 16.5062, 80.648, ["Bezawada"]),
  p("Visakhapatnam", "Andhra Pradesh", 17.6868, 83.2185, ["Vizag"]),
  p("Warangal", "Telangana", 17.9689, 79.5941),

  // ─── Other district towns ───
  p("Akola", "Maharashtra", 20.7002, 77.0082),
  p("Alappuzha", "Kerala", 9.4981, 76.3388, ["Alleppey"]),
  p("Alwar", "Rajasthan", 27.553, 76.6346),
  p("Ambala", "Haryana", 30.3782, 76.7767),
  p("Anantapur", "Andhra Pradesh", 14.6819, 77.6006),
  p("Bardhaman", "West Bengal", 23.2324, 87.8615, ["Burdwan"]),
  p("Bathinda", "Punjab", 30.211, 74.9455, ["Bhatinda"]),
  p("Berhampur", "Odisha", 19.315, 84.7941, ["Brahmapur"]),
  p("Bhagalpur", "Bihar", 25.2425, 86.9842),
  p("Bharatpur", "Rajasthan", 27.2152, 77.493),
  p("Bhilwara", "Rajasthan", 25.3407, 74.6313),
  p("Bhuj", "Gujarat", 23.242, 69.6669),
  p("Bilaspur", "Chhattisgarh", 22.0797, 82.1409),
  p("Darbhanga", "Bihar", 26.1542, 85.8918),
  p("Darjeeling", "West Bengal", 27.041, 88.2663),
  p("Davanagere", "Karnataka", 14.4644, 75.9218),
  p("Dharamshala", "Himachal Pradesh", 32.219, 76.3234),
  p("Dibrugarh", "Assam", 27.4728, 94.912),
  p("Dindigul", "Tamil Nadu", 10.3673, 77.9803),
  p("Durg", "Chhattisgarh", 21.1904, 81.2849),
  p("Erode", "Tamil Nadu", 11.341, 77.7172),
  p("Gaya", "Bihar", 24.7914, 85.0002),
  p("Haldwani", "Uttarakhand", 29.2183, 79.513),
  p("Hisar", "Haryana", 29.1492, 75.7217),
  p("Hoshiarpur", "Punjab", 31.5143, 75.9115),
  p("Hosur", "Tamil Nadu", 12.7409, 77.8253),
  p("Jalgaon", "Maharashtra", 21.0077, 75.5626),
  p("Jorhat", "Assam", 26.7509, 94.2037),
  p("Junagadh", "Gujarat", 21.5222, 70.4579),
  p("Kakinada", "Andhra Pradesh", 16.9891, 82.2475),
  p("Kannur", "Kerala", 11.8745, 75.3704, ["Cannanore"]),
  p("Karimnagar", "Telangana", 18.4386, 79.1288),
  p("Karnal", "Haryana", 29.6857, 76.9905),
  p("Kharagpur", "West Bengal", 22.346, 87.232),
  p("Khammam", "Telangana", 17.2473, 80.1514),
  p("Kollam", "Kerala", 8.8932, 76.6141, ["Quilon"]),
  p("Kottayam", "Kerala", 9.5916, 76.5222),
  p("Kullu", "Himachal Pradesh", 31.9579, 77.1095),
  p("Kurnool", "Andhra Pradesh", 15.8281, 78.0373),
  p("Latur", "Maharashtra", 18.4088, 76.5604),
  p("Malda", "West Bengal", 25.0108, 88.1411, ["English Bazar"]),
  p("Mandi", "Himachal Pradesh", 31.7087, 76.932),
  p("Margao", "Goa", 15.2832, 73.9862, ["Madgaon"]),
  p("Mehsana", "Gujarat", 23.588, 72.3693),
  p("Mirzapur", "Uttar Pradesh", 25.1337, 82.5644),
  p("Mohali", "Punjab", 30.7046, 76.7179, ["Sahibzada Ajit Singh Nagar"]),
  p("Muzaffarnagar", "Uttar Pradesh", 29.4727, 77.7085),
  p("Muzaffarpur", "Bihar", 26.1209, 85.3647),
  p("Nainital", "Uttarakhand", 29.3803, 79.4636),
  p("Nizamabad", "Telangana", 18.6725, 78.0941),
  p("Palakkad", "Kerala", 10.7867, 76.6548, ["Palghat"]),
  p("Panchkula", "Haryana", 30.6942, 76.8606),
  p("Panipat", "Haryana", 29.3909, 76.9635),
  p("Pathankot", "Punjab", 32.2643, 75.6421),
  p("Patiala", "Punjab", 30.3398, 76.3869),
  p("Purnia", "Bihar", 25.7771, 87.4753),
  p("Rajahmundry", "Andhra Pradesh", 17.0005, 81.804, ["Rajamahendravaram"]),
  p("Ratnagiri", "Maharashtra", 16.9902, 73.312),
  p("Rewa", "Madhya Pradesh", 24.5362, 81.3037),
  p("Rohtak", "Haryana", 28.8955, 76.6066),
  p("Sagar", "Madhya Pradesh", 23.8388, 78.7378),
  p("Sambalpur", "Odisha", 21.4669, 83.9812),
  p("Sangli", "Maharashtra", 16.8524, 74.5815),
  p("Satara", "Maharashtra", 17.6805, 74.0183),
  p("Shivamogga", "Karnataka", 13.9299, 75.5681, ["Shimoga"]),
  p("Sikar", "Rajasthan", 27.6094, 75.1399),
  p("Silchar", "Assam", 24.8333, 92.7789),
  p("Sonipat", "Haryana", 28.9931, 77.0151),
  p("Tezpur", "Assam", 26.6528, 92.7926),
  p("Thoothukudi", "Tamil Nadu", 8.7642, 78.1348, ["Tuticorin"]),
  p("Tiruppur", "Tamil Nadu", 11.1085, 77.3411),
  p("Tirunelveli", "Tamil Nadu", 8.7139, 77.7567),
  p("Tumakuru", "Karnataka", 13.3379, 77.1173, ["Tumkur"]),
  p("Udhagamandalam", "Tamil Nadu", 11.4102, 76.695, ["Ooty"]),
  p("Udupi", "Karnataka", 13.3409, 74.7421),
  p("Vellore", "Tamil Nadu", 12.9165, 79.1325),
  p("Wardha", "Maharashtra", 20.7453, 78.6022),

  // ─── Towns people keep a calendar for ───
  p("Anandpur Sahib", "Punjab", 31.2355, 76.4978),
  p("Ayodhya", "Uttar Pradesh", 26.7922, 82.1998, ["Faizabad"]),
  p("Bhadrachalam", "Telangana", 17.6688, 80.8936),
  p("Bodh Gaya", "Bihar", 24.6961, 84.9869),
  p("Chidambaram", "Tamil Nadu", 11.3993, 79.6936),
  p("Deoghar", "Jharkhand", 24.482, 86.696, ["Baidyanath Dham"]),
  p("Dwarka", "Gujarat", 22.2394, 68.9678),
  p("Guruvayur", "Kerala", 10.5943, 76.0411),
  p("Haridwar", "Uttarakhand", 29.9457, 78.1642),
  p("Kanchipuram", "Tamil Nadu", 12.8342, 79.7036, ["Kanchi"]),
  p("Kanyakumari", "Tamil Nadu", 8.0883, 77.5385),
  p("Katra", "Jammu and Kashmir", 32.9916, 74.9319, ["Vaishno Devi"]),
  p("Konark", "Odisha", 19.8876, 86.0945),
  p("Kumbakonam", "Tamil Nadu", 10.9617, 79.3881),
  p("Kurukshetra", "Haryana", 29.9695, 76.8783),
  p("Mathura", "Uttar Pradesh", 27.4924, 77.6737),
  p("Mayapur", "West Bengal", 23.423, 88.388),
  p("Mount Abu", "Rajasthan", 24.5926, 72.7156, ["Dilwara"]),
  p("Nabadwip", "West Bengal", 23.4036, 88.3676, ["Navadvipa"]),
  p("Nanded", "Maharashtra", 19.1383, 77.321, ["Hazur Sahib"]),
  p("Nathdwara", "Rajasthan", 24.9382, 73.8229),
  p("Palitana", "Gujarat", 21.5222, 71.8237, ["Shatrunjaya"]),
  p("Pandharpur", "Maharashtra", 17.6792, 75.331),
  p("Pavapuri", "Bihar", 25.0917, 85.5391, ["Pawapuri"]),
  p("Puri", "Odisha", 19.8135, 85.8312, ["Jagannath Puri"]),
  p("Pushkar", "Rajasthan", 26.4897, 74.5511),
  p("Rameswaram", "Tamil Nadu", 9.2876, 79.3129),
  p("Rishikesh", "Uttarakhand", 30.0869, 78.2676),
  p("Sabarimala", "Kerala", 9.4346, 77.0814),
  p("Shikharji", "Jharkhand", 23.962, 86.135, ["Sammed Shikharji", "Parasnath"]),
  p("Shirdi", "Maharashtra", 19.7645, 74.4776),
  p("Shravanabelagola", "Karnataka", 12.8591, 76.4885),
  p("Somnath", "Gujarat", 20.888, 70.4012, ["Prabhas Patan", "Veraval"]),
  p("Srisailam", "Andhra Pradesh", 16.073, 78.868),
  p("Sultanpur Lodhi", "Punjab", 31.215, 75.197),
  p("Talwandi Sabo", "Punjab", 29.9833, 75.0833, ["Damdama Sahib"]),
  p("Thanjavur", "Tamil Nadu", 10.787, 79.1378, ["Tanjore"]),
  p("Tirupati", "Andhra Pradesh", 13.6288, 79.4192, ["Tirumala"]),
  p("Tiruvannamalai", "Tamil Nadu", 12.2253, 79.0747),
  p("Ujjain", "Madhya Pradesh", 23.1765, 75.7885, ["Avantika"]),
  p("Vrindavan", "Uttar Pradesh", 27.565, 77.6593, ["Brindavan"]),
];

export type PlaceMatch =
  | { kind: "found"; place: IndianPlace }
  | { kind: "ambiguous"; candidates: IndianPlace[] }
  | { kind: "unknown" };

const RENAMED = new Map(
  Object.entries(PLACE_ALIASES).map(([old, current]) => [normaliseName(old), current]),
);

function namesOf(place: IndianPlace): string[] {
  return [place.name, ...place.aliases];
}

function verdict(rows: IndianPlace[]): PlaceMatch | null {
  if (rows.length === 0) return null;
  const unique = [...new Set(rows)];
  return unique.length === 1
    ? { kind: "found", place: unique[0]! }
    : { kind: "ambiguous", candidates: unique };
}

/**
 * The place a spoken name means. "Chennai, Tamil Nadu" is read as Chennai, and
 * the state after the comma is used only to choose between two places that
 * would otherwise be ambiguous.
 */
export function findPlace(query: string): PlaceMatch {
  const [head = "", ...rest] = query.split(",");
  const cleaned = head.trim().replace(/\s+city$/i, "");
  const q = normaliseName(cleaned);
  if (q.length < 3) return { kind: "unknown" };

  const state = normaliseName(rest.join(" "));
  const narrow = (rows: IndianPlace[]): IndianPlace[] => {
    if (state === "" || rows.length < 2) return rows;
    const inState = rows.filter((r) => normaliseName(r.state) === state);
    return inState.length > 0 ? inState : rows;
  };

  const renamed = RENAMED.get(q);
  const target = renamed ? normaliseName(renamed) : q;

  // Three passes, in order of trust: the place's own name, one of its other
  // names, then the spelling skeleton. The first pass with any hit decides.
  const byName = INDIAN_PLACES.filter((r) => normaliseName(r.name) === target);
  const byAlias = INDIAN_PLACES.filter((r) => r.aliases.some((a) => normaliseName(a) === q));
  const skeleton = nameSkeleton(cleaned);
  const bySkeleton =
    skeleton.length < 3
      ? []
      : INDIAN_PLACES.filter((r) => namesOf(r).some((n) => nameSkeleton(n) === skeleton));

  return (
    verdict(narrow(byName)) ??
    verdict(narrow(byAlias)) ??
    verdict(narrow(bySkeleton)) ?? { kind: "unknown" }
  );
}
