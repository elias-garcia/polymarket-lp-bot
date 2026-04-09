/** Token ID (YES or NO token) */
export type TokenId = string;

/** Market ID — the condition ID (bytes32 hash) that identifies a market. */
export type MarketId = string;

export type Side = "BUY" | "SELL";
export type TokenSide = "YES" | "NO";

export type Token = Readonly<{
  tokenId: TokenId;
  side: TokenSide;
  outcome: string;
}>;

export type Market = Readonly<{
  marketId: MarketId;
  slug: string;
  question: string;
  yesToken: Token;
  noToken: Token;
  active: boolean;
  closed: boolean;
  endDate: Date;
  minTickSize: number;
  minOrderSize: number;
}>;

export type OrderbookLevel = Readonly<{
  price: number;
  size: number;
}>;

export type Orderbook = Readonly<{
  marketId: MarketId;
  tokenId: TokenId;
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  timestamp: Date;
}>;
