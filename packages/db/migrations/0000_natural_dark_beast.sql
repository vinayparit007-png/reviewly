CREATE TABLE "chunks" (
	"id" serial PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"file" text NOT NULL,
	"symbol_name" text,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"content" text NOT NULL,
	"search_text" text NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
	"embedding" vector(1536)
);
--> statement-breakpoint
CREATE TABLE "edges" (
	"id" serial PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"kind" text NOT NULL,
	"src_symbol_id" integer,
	"src_file" text NOT NULL,
	"line" integer,
	"dst_name" text NOT NULL,
	"dst_symbol_id" integer
);
--> statement-breakpoint
CREATE TABLE "feedback_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"github_comment_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"author" text NOT NULL,
	"body" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "file_hashes" (
	"repo" text NOT NULL,
	"file" text NOT NULL,
	"hash" text NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_hashes_repo_file_pk" PRIMARY KEY("repo","file")
);
--> statement-breakpoint
CREATE TABLE "installations" (
	"id" bigint PRIMARY KEY NOT NULL,
	"account_login" text NOT NULL,
	"suspended" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "learnings" (
	"id" serial PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"rule" text NOT NULL,
	"path_glob" text,
	"category" text,
	"source_comment_id" bigint,
	"author" text,
	"embedding" vector(1536),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" serial PRIMARY KEY NOT NULL,
	"review_id" integer,
	"installation_id" bigint,
	"repo" text,
	"purpose" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"cached_input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" real DEFAULT 0 NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"ok" boolean DEFAULT true NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posted_comments" (
	"id" serial PRIMARY KEY NOT NULL,
	"review_id" integer NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"github_comment_id" bigint,
	"path" text NOT NULL,
	"line" integer NOT NULL,
	"side" text NOT NULL,
	"severity" text NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"fingerprint" text NOT NULL,
	"embedding" vector(1536),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_index_state" (
	"repo" text PRIMARY KEY NOT NULL,
	"last_indexed_sha" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"installation_id" bigint NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"base_sha" text,
	"from_sha" text,
	"mode" text DEFAULT 'full' NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"check_run_id" bigint,
	"summary_comment_id" bigint,
	"findings_proposed" integer DEFAULT 0 NOT NULL,
	"findings_posted" integer DEFAULT 0 NOT NULL,
	"dropped" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"stage_timings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cost_usd" real DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "symbols" (
	"id" serial PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"file" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"parent" text,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"signature" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "chunks_file_idx" ON "chunks" USING btree ("repo","file");--> statement-breakpoint
CREATE INDEX "chunks_tsv_idx" ON "chunks" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "chunks_embedding_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "edges_dst_idx" ON "edges" USING btree ("repo","kind","dst_name");--> statement-breakpoint
CREATE INDEX "edges_src_idx" ON "edges" USING btree ("repo","src_symbol_id");--> statement-breakpoint
CREATE INDEX "edges_file_idx" ON "edges" USING btree ("repo","src_file");--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_uq" ON "feedback_events" USING btree ("github_comment_id","kind","author");--> statement-breakpoint
CREATE INDEX "learnings_repo_idx" ON "learnings" USING btree ("repo");--> statement-breakpoint
CREATE INDEX "llm_calls_inst_idx" ON "llm_calls" USING btree ("installation_id","created_at");--> statement-breakpoint
CREATE INDEX "llm_calls_review_idx" ON "llm_calls" USING btree ("review_id");--> statement-breakpoint
CREATE INDEX "posted_pr_idx" ON "posted_comments" USING btree ("repo","pr_number");--> statement-breakpoint
CREATE UNIQUE INDEX "posted_gh_id_uq" ON "posted_comments" USING btree ("github_comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reviews_job_id_uq" ON "reviews" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "reviews_pr_idx" ON "reviews" USING btree ("repo","pr_number","created_at");--> statement-breakpoint
CREATE INDEX "symbols_file_idx" ON "symbols" USING btree ("repo","file");--> statement-breakpoint
CREATE INDEX "symbols_name_idx" ON "symbols" USING btree ("repo","name");