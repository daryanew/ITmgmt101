export const EQUIPMENT_CATEGORIES = ["SOUND", "LIGHTING", "VIDEO", "STAGE"] as const;
export type EquipmentCategory = (typeof EQUIPMENT_CATEGORIES)[number];

export const EQUIPMENT_CONDITIONS = ["GOOD", "FAIR", "NEEDS_REPAIR"] as const;
export type EquipmentCondition = (typeof EQUIPMENT_CONDITIONS)[number];

export const EQUIPMENT_STATUSES = ["AVAILABLE", "IN_USE", "MAINTENANCE"] as const;
export type EquipmentStatus = (typeof EQUIPMENT_STATUSES)[number];

export const EQUIPMENT_CATEGORY_LABELS: Record<EquipmentCategory, string> = {
  SOUND: "Звук",
  LIGHTING: "Свет",
  VIDEO: "Видео",
  STAGE: "Сценическое оборудование",
};

export const EQUIPMENT_CONDITION_LABELS: Record<EquipmentCondition, string> = {
  GOOD: "Хорошее",
  FAIR: "Удовлетворительное",
  NEEDS_REPAIR: "Требует ремонта",
};

export const EQUIPMENT_STATUS_LABELS: Record<EquipmentStatus, string> = {
  AVAILABLE: "Доступно",
  IN_USE: "Используется",
  MAINTENANCE: "На обслуживании",
};

export type EquipmentPassport = {
  id: string;
  name: string;
  category: EquipmentCategory;
  condition: EquipmentCondition;
  status: EquipmentStatus;
  currentHolderId: string | null;
  currentHolderName: string | null;
  currentLocationId: string | null;
  currentLocationName: string | null;
};

export const DEMO_EQUIPMENT: EquipmentPassport[] = [
  {
    id: "EQ-00001",
    name: "L-Acoustics K2 Speaker",
    category: "SOUND",
    condition: "GOOD",
    status: "AVAILABLE",
    currentHolderId: null,
    currentHolderName: null,
    currentLocationId: null,
    currentLocationName: null,
  },
  {
    id: "EQ-00002",
    name: "Yamaha CL5 Digital Mixing Console",
    category: "SOUND",
    condition: "GOOD",
    status: "IN_USE",
    currentHolderId: "DEMO-EMP-001",
    currentHolderName: "Анна Петрова",
    currentLocationId: "DEMO-LOC-204",
    currentLocationName: "Аудитория 204",
  },
  {
    id: "EQ-00003",
    name: "Shure ULX-D Wireless Microphone",
    category: "SOUND",
    condition: "FAIR",
    status: "AVAILABLE",
    currentHolderId: null,
    currentHolderName: null,
    currentLocationId: "DEMO-LOC-STORE-01",
    currentLocationName: "Склад оборудования",
  },
  {
    id: "EQ-00004",
    name: "Robe Pointe Moving Light",
    category: "LIGHTING",
    condition: "GOOD",
    status: "AVAILABLE",
    currentHolderId: null,
    currentHolderName: null,
    currentLocationId: "DEMO-LOC-STORE-02",
    currentLocationName: "Склад светового оборудования",
  },
  {
    id: "EQ-00005",
    name: "Blackmagic ATEM Television Studio HD8",
    category: "VIDEO",
    condition: "GOOD",
    status: "IN_USE",
    currentHolderId: "DEMO-EMP-002",
    currentHolderName: "Дмитрий Соколов",
    currentLocationId: "DEMO-LOC-STUDIO-01",
    currentLocationName: "Телестудия",
  },
  {
    id: "EQ-00006",
    name: "K&M Speaker Stand",
    category: "STAGE",
    condition: "NEEDS_REPAIR",
    status: "MAINTENANCE",
    currentHolderId: null,
    currentHolderName: null,
    currentLocationId: "DEMO-LOC-WORKSHOP-01",
    currentLocationName: "Мастерская оборудования",
  },
];

export function getDemoEquipment(id: string): EquipmentPassport | null {
  return DEMO_EQUIPMENT.find((equipment) => equipment.id === id) ?? null;
}

export function listDemoEquipment(): EquipmentPassport[] {
  return DEMO_EQUIPMENT;
}
