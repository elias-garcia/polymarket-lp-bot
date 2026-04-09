import type { MarketId, TokenId, Side } from "./market";

export type OrderId = string;

export type OrderStatus =
  | "PENDING"
  | "LIVE"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELLED"
  | "EXPIRED";

export type OrderType = "GTC" | "GTD" | "FOK";

export type Order = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  originalSize: number;
  remainingSize: number;
  status: OrderStatus;
  orderType: OrderType;
  layer: number;
  createdAt: Date;
}>;

export type Fill = Readonly<{
  fillId: string;
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  size: number;
  fee: number;
  timestamp: Date;
}>;

export type ActiveOrder = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  size: number;
  layer: number;
  placedAt: Date;
}>;
