import { MongoClient, type Db, type Collection } from "mongodb";
import { env, assertRequiredEnv } from "./env.js";

export type UserRole = "customer" | "vendor" | "admin";
export type SubscriptionPlan = "free" | "premium";
export type MenuItemStatus = "pending" | "approved" | "rejected" | "inactive";
export type OrderStatus = "pending" | "accepted" | "rejected" | "cancelled";
export type PrepStage = "queued" | "baking" | "packed" | "out_for_delivery";
export const PREP_STAGES: PrepStage[] = ["queued", "baking", "packed", "out_for_delivery"];
export type TransactionStatus = "pending" | "paid" | "failed" | "refunded" | "cancelled";

export const PIZZA_CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
] as const;

export type PizzaCategory = (typeof PIZZA_CATEGORIES)[number];

export interface AddressEntry {
  id: string;
  label: string;
  line: string;
  phone?: string;
  isDefault?: boolean;
}

export interface MenuOptionChoice {
  id: string;
  label: string;
  priceDelta: number;
}

export interface MenuOptionGroup {
  id: string;
  name: string;
  required?: boolean;
  maxSelections?: number;
  choices: MenuOptionChoice[];
}

export interface MenuItemReview {
  id: string;
  customerId: string;
  customerName: string;
  rating: number;
  comment: string;
  verified?: boolean;
  createdAt: string;
  vendorReply?: {
    text: string;
    createdAt: string;
  } | null;
}

export interface MenuModerationEvent {
  status: MenuItemStatus;
  note?: string;
  timestamp: string;
  actorRole: UserRole;
}

export interface VendorOffer {
  id: string;
  code: string;
  title: string;
  description?: string;
  kind: "percent" | "flat";
  value: number;
  minSubtotal?: number;
  active: boolean;
  expiresAt?: string | null;
}

export interface VendorStorefront {
  tagline?: string;
  story?: string;
  coverImage?: string;
  openTime?: string;
  closeTime?: string;
  closedDays?: number[];
  deliveryZones?: string[];
  instagram?: string;
}

export interface UserDoc {
  _id?: unknown;
  id?: string;
  name: string;
  email: string;
  image?: string | null;
  role: UserRole;
  isBlocked: boolean;
  businessName?: string | null;
  phone?: string | null;
  addresses?: AddressEntry[];
  loyaltyPoints?: number;
  storefront?: VendorStorefront;
  offers?: VendorOffer[];
  autoAcceptOrders?: boolean;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt?: string | null;
  subscriptionCancelAtPeriodEnd?: boolean;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface MenuItemDoc {
  id: string;
  vendorId: string;
  itemName: string;
  category: PizzaCategory;
  description: string;
  price: number;
  location: string;
  images: string[];
  status: MenuItemStatus;
  prepTimeMinutes?: number;
  isVegetarian?: boolean;
  isSpicy?: boolean;
  rating?: number;
  ratingCount?: number;
  reviews?: MenuItemReview[];
  moderationNote?: string;
  moderationHistory?: MenuModerationEvent[];
  options?: MenuOptionGroup[];
  calories?: number;
  allergens?: string[];
  ingredients?: string[];
  soldOutDates?: string[];
  isDemoData?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OrderSelectedOption {
  groupName: string;
  choiceLabel: string;
  priceDelta: number;
}

export interface OrderStatusHistoryEntry {
  status: OrderStatus;
  timestamp: string;
  actorRole: UserRole | "system";
  note?: string;
}

export interface OrderItemSnapshot {
  itemId: string;
  itemName: string;
  image?: string;
  quantity: number;
  unitPrice: number;
  lineSubtotal: number;
  selectedOptions?: OrderSelectedOption[];
}

export interface OrderMessage {
  id: string;
  senderRole: UserRole;
  senderName: string;
  text: string;
  createdAt: string;
}

export interface OrderGiftInfo {
  recipientName?: string;
  recipientPhone?: string;
  note?: string;
  hidePrices?: boolean;
}

export interface PrepStageHistoryEntry {
  stage: PrepStage;
  timestamp: string;
  actorRole: UserRole | "system";
}

export interface OrderDoc {
  id: string;
  itemId: string;
  vendorId: string;
  customerId: string;
  items?: OrderItemSnapshot[];
  quantity?: number;
  unitPrice?: number;
  subtotal?: number;
  total?: number;
  itemsSubtotal?: number;
  discount?: number;
  offerDiscount?: number;
  offerCode?: string;
  offerTitle?: string;
  pointsRedeemed?: number;
  pointsDiscount?: number;
  pointsEarned?: number;
  pointsRefunded?: boolean;
  loyaltyAwarded?: boolean;
  paymentMethod?: "cod" | "stripe";
  paymentStatus?: "unpaid" | "collected" | "paid";
  stripeSessionId?: string | null;
  deliveryDate: string;
  deliverySlot?: string;
  deliveryAddress: string;
  message: string;
  gift?: OrderGiftInfo;
  status: OrderStatus;
  prepStage?: PrepStage;
  prepStageHistory?: PrepStageHistoryEntry[];
  messages?: OrderMessage[];
  statusHistory: OrderStatusHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface TransactionDoc {
  id: string;
  vendorId: string;
  plan: "premium";
  amount: number;
  currency: string;
  stripeSessionId: string;
  stripeSubscriptionId?: string | null;
  processedEventIds?: string[];
  status: TransactionStatus;
  createdAt: string;
  updatedAt: string;
}

let client: MongoClient | null = null;
let database: Db | null = null;
let connectPromise: Promise<Db> | null = null;

export async function connectMongo(): Promise<Db> {
  if (database) return database;
  if (connectPromise) return connectPromise;
  assertRequiredEnv();

  connectPromise = (async () => {
    try {
      client = new MongoClient(env.mongodbUri, {
        serverSelectionTimeoutMS: 8000,
        maxPoolSize: 15,
      });
      await client.connect();
      const db = client.db(env.mongodbDbName);
      await db.command({ ping: 1 });
      await ensureIndexes(db);
      database = db;
      return db;
    } catch (err) {
      connectPromise = null;
      throw err;
    }
  })();

  return connectPromise;
}

export function getDb(): Db {
  if (!database) {
    throw new Error("MongoDB is not connected. Call connectMongo() before handling requests.");
  }
  return database;
}

export function isMongoConnected(): boolean {
  return Boolean(database);
}

/**
 * Better Auth MongoDB adapter stores users in the "user" collection by default.
 */
export function usersCol(): Collection<UserDoc> {
  return getDb().collection<UserDoc>("user");
}

export function menuItemsCol(): Collection<MenuItemDoc> {
  return getDb().collection<MenuItemDoc>("menuItems");
}

export function ordersCol(): Collection<OrderDoc> {
  return getDb().collection<OrderDoc>("orders");
}

export function transactionsCol(): Collection<TransactionDoc> {
  return getDb().collection<TransactionDoc>("transactions");
}

export function normalizeUserId(u: UserDoc): string {
  return String(u.id || u._id || "");
}

async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection("menuItems").createIndex({ id: 1 }, { unique: true }),
    db.collection("menuItems").createIndex({ status: 1, category: 1, price: 1 }),
    db.collection("menuItems").createIndex({ vendorId: 1, status: 1 }),
    db.collection("menuItems").createIndex({ location: 1 }),
    db.collection("orders").createIndex({ id: 1 }, { unique: true }),
    db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ vendorId: 1, status: 1, createdAt: -1 }),
    db.collection("orders").createIndex(
      { customerId: 1, itemId: 1, deliveryDate: 1 },
      { unique: true, partialFilterExpression: { status: { $in: ["pending", "accepted"] } } }
    ),
    db.collection("transactions").createIndex({ id: 1 }, { unique: true }),
    db.collection("transactions").createIndex({ stripeSessionId: 1 }, { unique: true }),
    db.collection("transactions").createIndex({ vendorId: 1, createdAt: -1 }),
  ]);
}
