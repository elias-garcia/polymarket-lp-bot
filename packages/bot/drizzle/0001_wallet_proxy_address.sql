-- Add proxy_address to wallet_credentials.
-- Stores the Gnosis Safe proxy wallet address when PROXY_WALLET_ADDRESS is set.
-- Required for the /rewards/user/markets endpoint which credits rewards to the
-- proxy address and expects it in POLY_ADDRESS (not the EOA) when signatureType=2.
-- Nullable: NULL for plain EOA wallets.
DO $$ BEGIN
  ALTER TABLE "wallet_credentials" ADD COLUMN "proxy_address" text;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;
