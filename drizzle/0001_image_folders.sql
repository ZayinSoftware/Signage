CREATE TABLE "signage_image_folders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signage_image_folders_name_check" CHECK (length(btrim("signage_image_folders"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "signage_image_assets" ADD COLUMN "folder_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "signage_image_folders_name_key" ON "signage_image_folders" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "signage_image_assets" ADD CONSTRAINT "signage_image_assets_folder_id_signage_image_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."signage_image_folders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signage_image_assets_folder_idx" ON "signage_image_assets" USING btree ("folder_id");