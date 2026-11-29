CREATE SCHEMA "agtmx";
--> statement-breakpoint
CREATE TABLE "agtmx"."account" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."agent_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"agent_id" uuid NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"prefix" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "agtmx"."agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"disabled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "agtmx"."attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"message_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_id" text,
	"inline" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"mailbox_id" uuid,
	"agent_id" uuid,
	"detail" jsonb NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."delivery_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"message_id" uuid NOT NULL,
	"provider_event_id" text NOT NULL UNIQUE,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_events_type_check" CHECK ("type" in ('accepted', 'delivered', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "agtmx"."endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"address" text NOT NULL UNIQUE,
	CONSTRAINT "endpoints_mailbox_id_channel_key" UNIQUE("mailbox_id","channel"),
	CONSTRAINT "endpoints_channel_check" CHECK ("channel" = 'email')
);
--> statement-breakpoint
CREATE TABLE "agtmx"."invitation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"inviter_id" uuid NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."mailbox_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mailbox_id" uuid NOT NULL,
	"agent_id" uuid,
	"user_id" uuid,
	"permission" text NOT NULL,
	"granted_by" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by" uuid,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mailbox_grants_permission_check" CHECK ("permission" in ('read', 'send')),
	CONSTRAINT "mailbox_grants_one_principal_check" CHECK (("agent_id" is null) <> ("user_id" is null))
);
--> statement-breakpoint
CREATE TABLE "agtmx"."mailboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."member" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_organization_id_user_id_key" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "agtmx"."messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mailbox_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"endpoint_id" uuid,
	"direction" text NOT NULL,
	"channel" text NOT NULL,
	"parent_id" uuid,
	"from_address" text NOT NULL,
	"reply_to" text[],
	"to" jsonb NOT NULL,
	"cc" jsonb DEFAULT '[]' NOT NULL,
	"bcc" jsonb DEFAULT '[]' NOT NULL,
	"subject" text,
	"text" text NOT NULL,
	"html" text,
	"wire_message_id" text,
	"in_reply_to" text,
	"references" text[] DEFAULT '{}'::text[] NOT NULL,
	"email_receipt" jsonb,
	"receipt_address" text,
	"provider_receipt_id" text,
	"status" text NOT NULL,
	"received_at" timestamp with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_direction_check" CHECK ("direction" in ('inbound', 'outbound')),
	CONSTRAINT "messages_channel_check" CHECK ("channel" = 'email'),
	CONSTRAINT "messages_status_check" CHECK ("status" in ('queued', 'accepted', 'delivered', 'rejected', 'uncertain'))
);
--> statement-breakpoint
CREATE TABLE "agtmx"."organization" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"slug" text NOT NULL UNIQUE,
	"logo" text,
	"metadata" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."outbound_requests" (
	"mailbox_id" uuid,
	"idempotency_key" text,
	"content_hash" text NOT NULL,
	"message_id" uuid,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_requests_pkey" PRIMARY KEY("mailbox_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "agtmx"."send_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"message_id" uuid NOT NULL,
	"transport" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_message_id" text,
	"error_code" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "send_attempts_status_check" CHECK ("status" in ('pending', 'accepted', 'rejected', 'uncertain'))
);
--> statement-breakpoint
CREATE TABLE "agtmx"."session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"token" text NOT NULL UNIQUE,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" uuid NOT NULL,
	"active_organization_id" uuid,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mailbox_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"forwarded" boolean DEFAULT false NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "threads_channel_check" CHECK ("channel" = 'email')
);
--> statement-breakpoint
CREATE TABLE "agtmx"."user" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agtmx"."verification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "agtmx"."account" ("user_id");--> statement-breakpoint
CREATE INDEX "agent_tokens_agent_id_idx" ON "agtmx"."agent_tokens" ("agent_id");--> statement-breakpoint
CREATE INDEX "agents_organization_id_idx" ON "agtmx"."agents" ("organization_id");--> statement-breakpoint
CREATE INDEX "attachments_message_id_idx" ON "agtmx"."attachments" ("message_id");--> statement-breakpoint
CREATE INDEX "audit_events_organization_id_idx" ON "agtmx"."audit_events" ("organization_id");--> statement-breakpoint
CREATE INDEX "delivery_events_message_id_idx" ON "agtmx"."delivery_events" ("message_id");--> statement-breakpoint
CREATE INDEX "invitation_organization_id_idx" ON "agtmx"."invitation" ("organization_id");--> statement-breakpoint
CREATE INDEX "invitation_email_idx" ON "agtmx"."invitation" ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "mailbox_grants_active_agent_key" ON "agtmx"."mailbox_grants" ("mailbox_id","agent_id","permission") WHERE "revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "mailbox_grants_active_user_key" ON "agtmx"."mailbox_grants" ("mailbox_id","user_id","permission") WHERE "revoked_at" is null;--> statement-breakpoint
CREATE INDEX "mailbox_grants_agent_id_idx" ON "agtmx"."mailbox_grants" ("agent_id");--> statement-breakpoint
CREATE INDEX "mailbox_grants_user_id_idx" ON "agtmx"."mailbox_grants" ("user_id");--> statement-breakpoint
CREATE INDEX "mailboxes_organization_id_idx" ON "agtmx"."mailboxes" ("organization_id");--> statement-breakpoint
CREATE INDEX "member_user_id_idx" ON "agtmx"."member" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_receipt_address_provider_receipt_id_key" ON "agtmx"."messages" ("receipt_address","provider_receipt_id") WHERE "provider_receipt_id" is not null;--> statement-breakpoint
CREATE INDEX "messages_mailbox_id_direction_id_idx" ON "agtmx"."messages" ("mailbox_id","direction","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "messages_mailbox_id_id_idx" ON "agtmx"."messages" ("mailbox_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "messages_mailbox_id_received_at_idx" ON "agtmx"."messages" ("mailbox_id","received_at");--> statement-breakpoint
CREATE INDEX "messages_mailbox_id_wire_message_id_idx" ON "agtmx"."messages" ("mailbox_id","wire_message_id");--> statement-breakpoint
CREATE INDEX "messages_thread_mailbox_id_idx" ON "agtmx"."messages" ("thread_id","mailbox_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "send_attempts_message_id_idx" ON "agtmx"."send_attempts" ("message_id");--> statement-breakpoint
CREATE INDEX "send_attempts_provider_message_id_idx" ON "agtmx"."send_attempts" ("provider_message_id");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "agtmx"."session" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "agtmx"."verification" ("identifier");--> statement-breakpoint
ALTER TABLE "agtmx"."account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "agtmx"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."agent_tokens" ADD CONSTRAINT "agent_tokens_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agtmx"."agents"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."agent_tokens" ADD CONSTRAINT "agent_tokens_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "agtmx"."user"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."agents" ADD CONSTRAINT "agents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."attachments" ADD CONSTRAINT "attachments_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "agtmx"."messages"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."attachments" ADD CONSTRAINT "attachments_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."audit_events" ADD CONSTRAINT "audit_events_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."audit_events" ADD CONSTRAINT "audit_events_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "agtmx"."user"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."audit_events" ADD CONSTRAINT "audit_events_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."audit_events" ADD CONSTRAINT "audit_events_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agtmx"."agents"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."delivery_events" ADD CONSTRAINT "delivery_events_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "agtmx"."messages"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."endpoints" ADD CONSTRAINT "endpoints_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."endpoints" ADD CONSTRAINT "endpoints_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "agtmx"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."mailbox_grants" ADD CONSTRAINT "mailbox_grants_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."mailbox_grants" ADD CONSTRAINT "mailbox_grants_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agtmx"."agents"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."mailbox_grants" ADD CONSTRAINT "mailbox_grants_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "agtmx"."user"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."mailbox_grants" ADD CONSTRAINT "mailbox_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by") REFERENCES "agtmx"."user"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."mailbox_grants" ADD CONSTRAINT "mailbox_grants_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by") REFERENCES "agtmx"."user"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."mailboxes" ADD CONSTRAINT "mailboxes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."member" ADD CONSTRAINT "member_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "agtmx"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."member" ADD CONSTRAINT "member_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "agtmx"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."messages" ADD CONSTRAINT "messages_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."messages" ADD CONSTRAINT "messages_thread_id_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "agtmx"."threads"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."messages" ADD CONSTRAINT "messages_endpoint_id_endpoints_id_fkey" FOREIGN KEY ("endpoint_id") REFERENCES "agtmx"."endpoints"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agtmx"."messages" ADD CONSTRAINT "messages_parent_id_messages_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "agtmx"."messages"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."outbound_requests" ADD CONSTRAINT "outbound_requests_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."outbound_requests" ADD CONSTRAINT "outbound_requests_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "agtmx"."messages"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."send_attempts" ADD CONSTRAINT "send_attempts_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "agtmx"."messages"("id");--> statement-breakpoint
ALTER TABLE "agtmx"."session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "agtmx"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agtmx"."threads" ADD CONSTRAINT "threads_mailbox_id_mailboxes_id_fkey" FOREIGN KEY ("mailbox_id") REFERENCES "agtmx"."mailboxes"("id");