/**
 * 2026 Camp Accommodations schedule (Diocese of Lagos West Youth Chaplaincy).
 * Rooms marked RESERVE in the official document have status: "RESERVED" and
 * are excluded from camper allocation.
 */

const MALE_HOSTEL_NAME = "Male Hostel";
const FEMALE_HOSTEL_NAME = "Mrs Lydia Odedeji Hostel";

const makeNumberedFloorRooms = (floor, prefix) => [
  { roomName: `Room ${prefix}01`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}02`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}03`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}04`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}05`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}06`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}07`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}08`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}09`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}10`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}11`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}12`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}13`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}14`, capacity: 6, status: "AVAILABLE" },
  { roomName: `Room ${prefix}15`, capacity: 4, status: "AVAILABLE" },
  { roomName: `Room ${prefix}16`, capacity: 14, status: "RESERVED" },
  { roomName: `Room ${prefix}17`, capacity: 14, status: "RESERVED" },
  { roomName: `Room ${prefix}18`, capacity: 10, status: "AVAILABLE" },
].map((r) => ({
  hostelName: MALE_HOSTEL_NAME,
  gender: "Male",
  floor,
  direction: null,
  ...r,
}));

const MALE_ROOMS = [
  // 1. Primate Henry Ndukuba Floor (Downstairs)
  {
    hostelName: MALE_HOSTEL_NAME,
    gender: "Male",
    floor: "Primate Henry Ndukuba Floor",
    direction: "Left",
    roomName: "Big Room A",
    capacity: 12,
    status: "RESERVED",
  },
  {
    hostelName: MALE_HOSTEL_NAME,
    gender: "Male",
    floor: "Primate Henry Ndukuba Floor",
    direction: "Left",
    roomName: "Room C",
    capacity: 34,
    status: "AVAILABLE",
  },
  {
    hostelName: MALE_HOSTEL_NAME,
    gender: "Male",
    floor: "Primate Henry Ndukuba Floor",
    direction: "Right",
    roomName: "Big Room E",
    capacity: 44,
    status: "AVAILABLE",
  },
  {
    hostelName: MALE_HOSTEL_NAME,
    gender: "Male",
    floor: "Primate Henry Ndukuba Floor",
    direction: "Right",
    roomName: "Big Room D",
    capacity: 34,
    status: "AVAILABLE",
  },
  // 2. Archbishop Michael Fape Floor
  ...makeNumberedFloorRooms("Archbishop Michael Fape Floor", "1"),
  // 3. Bishop Olusola Odedeji Floor
  ...makeNumberedFloorRooms("Bishop Olusola Odedeji Floor", "2"),
  // 4. Bishop Peter Awelewa Floor
  ...makeNumberedFloorRooms("Bishop Peter Awelewa Floor", "3"),
];

// 3. Mrs Lydia Odedeji Hostel (FEMALE)
const FEMALE_ROOMS = [
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Right",
    roomName: "Room A",
    capacity: 20,
    status: "RESERVED",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Left",
    roomName: "Room B",
    capacity: 20,
    status: "AVAILABLE",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Right",
    roomName: "Room D",
    capacity: 46,
    status: "AVAILABLE",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Left",
    roomName: "Room C",
    capacity: 46,
    status: "AVAILABLE",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Left",
    roomName: "Room E",
    capacity: 72,
    status: "AVAILABLE",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Right",
    roomName: "Room F",
    capacity: 72,
    status: "AVAILABLE",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Left",
    roomName: "Room H",
    capacity: 40,
    status: "RESERVED",
    note: "no beds",
  },
  {
    hostelName: FEMALE_HOSTEL_NAME,
    gender: "Female",
    floor: "Ground Floor",
    direction: "Right",
    roomName: "Room G",
    capacity: 46,
    status: "AVAILABLE",
  },
];

const ALL_HOSTEL_ROOMS = [...MALE_ROOMS, ...FEMALE_ROOMS];

module.exports = {
  MALE_HOSTEL_NAME,
  FEMALE_HOSTEL_NAME,
  MALE_ROOMS,
  FEMALE_ROOMS,
  ALL_HOSTEL_ROOMS,
};
