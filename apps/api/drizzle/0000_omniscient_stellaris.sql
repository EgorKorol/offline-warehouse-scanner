CREATE TABLE "failed_operations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sandbox_id" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"sku" text NOT NULL,
	"bin_code" text NOT NULL,
	"qty" integer NOT NULL,
	"payload_json" jsonb NOT NULL,
	"error_code" text NOT NULL,
	"error_message" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "inventory_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sandbox_id" text NOT NULL,
	"bin_code" text NOT NULL,
	"sku" text NOT NULL,
	"title" text NOT NULL,
	"barcode" text NOT NULL,
	"qty_available" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_qty_nonnegative" CHECK ("inventory_items"."qty_available" >= 0)
);
--> statement-breakpoint
CREATE TABLE "order_lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sandbox_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"sku" text NOT NULL,
	"title" text NOT NULL,
	"bin_code" text NOT NULL,
	"qty_required" integer NOT NULL,
	"qty_picked" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "order_lines_qty_bounds" CHECK ("order_lines"."qty_required" > 0 AND "order_lines"."qty_picked" >= 0 AND "order_lines"."qty_picked" <= "order_lines"."qty_required")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sandbox_id" text NOT NULL,
	"wave_code" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scan_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sandbox_id" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"sku" text NOT NULL,
	"bin_code" text NOT NULL,
	"qty" integer NOT NULL,
	"device_id" text NOT NULL,
	"scanned_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"response_snapshot" jsonb,
	CONSTRAINT "scan_events_qty_positive" CHECK ("scan_events"."qty" > 0)
);
--> statement-breakpoint
ALTER TABLE "failed_operations" ADD CONSTRAINT "failed_operations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scan_events" ADD CONSTRAINT "scan_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "failed_ops_sandbox_status_idx" ON "failed_operations" USING btree ("sandbox_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "failed_ops_sandbox_op_uidx" ON "failed_operations" USING btree ("sandbox_id","operation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_sandbox_bin_sku_uidx" ON "inventory_items" USING btree ("sandbox_id","bin_code","sku");--> statement-breakpoint
CREATE INDEX "order_lines_sandbox_idx" ON "order_lines" USING btree ("sandbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_lines_order_sku_bin_uidx" ON "order_lines" USING btree ("order_id","sku","bin_code");--> statement-breakpoint
CREATE INDEX "orders_sandbox_idx" ON "orders" USING btree ("sandbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_sandbox_wave_uidx" ON "orders" USING btree ("sandbox_id","wave_code");--> statement-breakpoint
CREATE INDEX "scan_events_sandbox_synced_idx" ON "scan_events" USING btree ("sandbox_id","synced_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scan_events_sandbox_op_uidx" ON "scan_events" USING btree ("sandbox_id","operation_id");