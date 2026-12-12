import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ThrottlerModule, ThrottlerGuard } from "@nestjs/throttler";
import { APP_GUARD } from "@nestjs/core";
import * as Joi from "joi";
import { AppController } from "./app.controller";
import { PrismaModule } from "./prisma/prisma.module";
import { CampaignsModule } from "./campaigns/campaigns.module";
import { LeadsModule } from "./leads/leads.module";
import { AnalyticsModule } from "./analytics/analytics.module";
import { ScraperModule } from "./scraper/scraper.module";
import { AiModule } from "./ai/ai.module";
import { SettingsModule } from "./settings/settings.module";
import { ExportModule } from "./export/export.module";
import { AuthModule } from "./auth/auth.module";
import { WorkspaceModule } from "./workspace/workspace.module";
import { MessagingModule } from "./messaging/messaging.module";
import { MarketingModule } from "./marketing/marketing.module";
import { EmailModule } from "./email/email.module";
import { EntitlementsModule } from "./entitlements/entitlements.module";
import { OnboardingProvisioningModule } from "./onboarding-provisioning/onboarding-provisioning.module";
import { aiEnvProblems, aiEnvMessage } from "./ai/ai-env";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: Joi.object({
        DATABASE_URL: Joi.string().required(),
        JWT_SECRET: Joi.string().min(16).required(),
        ENCRYPTION_KEY: Joi.string().base64().required(),
        REDIS_URL: Joi.string().default("redis://localhost:6379"),
        PORT: Joi.number().default(3001),
        NODE_ENV: Joi.string().valid("development", "production", "test").default("development"),
        OPENAI_API_KEY: Joi.string().allow("").default(""),
        OPENAI_MODEL: Joi.string().allow("").default(""),
        OPENAI_BASE_URL: Joi.string().allow("").default(""),
        OPENAI_REASONING_EFFORT: Joi.string().allow("").default(""),
        EMBEDDING_MODEL: Joi.string().allow("").default(""),
        EMBEDDING_BATCH_SIZE: Joi.number().integer().min(1).max(256).default(16),
        PUBLIC_API_URL: Joi.string().uri().allow("").optional(), // .env.example ships it empty
        EMAIL_DISABLED: Joi.string().valid("true", "false").optional(),
        ALLOW_LOCAL_UNSUBSCRIBE: Joi.string().valid("true", "false").optional(),
  EMAIL_ALLOW_PRIVATE_SMTP: Joi.string().valid("true", "false").optional(),
        NEXT_PUBLIC_APP_URL: Joi.string().default("http://localhost:3000"),
        CORS_ORIGINS: Joi.string().allow("").optional(),
        THROTTLE_TTL_MS: Joi.number().default(60000),
        THROTTLE_LIMIT: Joi.number().default(60),
        AUTH_THROTTLE_LIMIT: Joi.number().default(10),
        WA_AUTH_DIR: Joi.string().allow("").default(""),
        BRIEF_SOURCE_CHARS: Joi.number().default(30000),
        EDITION: Joi.string().valid("community", "hosted").default("community"),
        AI_ALLOW_PRIVATE_BASE_URL: Joi.string().valid("true", "false").optional(),
        WHATSAPP_CLOUD_PLUGIN: Joi.string().allow("").default(""),
        SCRAPER_MODE: Joi.string().valid("live", "fixture").default("live"),
        WHATSAPP_DISABLED: Joi.string().valid("true", "false").default("false"),
        ATTACHMENTS_DIR: Joi.string().optional(),
        REPLY_DRAFT_DELAY_MS: Joi.number().integer().min(0).max(600000).optional(),
        GEOCODER_DISABLED: Joi.string().valid("true", "false").default("false"),
        GEOCODER_URL: Joi.string().uri().optional(),
        GEOCODER_USER_AGENT: Joi.string().optional(),
        OVERPASS_URL: Joi.string().uri().optional(),
        OVERPASS_DISABLED: Joi.string().valid("true", "false").default("false"),
        OVERTURE_DISABLED: Joi.string().valid("true", "false").default("false"),
        OVERTURE_RELEASE: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}\.\d+$/).optional(),
        OVERTURE_PLACES_URL: Joi.string().optional(),
        OVERTURE_MIN_CONFIDENCE: Joi.number().min(0).max(1).optional(),
        OVERTURE_MEMORY_LIMIT: Joi.string().pattern(/^[0-9]{1,2}(\.[0-9])?GB$/).optional(),
        INVLY_PROVISION_SCRIPT: Joi.string().optional(),
        INVLY_PROVISION_CREDENTIALS_DIR: Joi.string().optional(),
        INVLY_BASE_DOMAIN: Joi.string().optional(),
      }).custom((env, helpers) => {
        // No built-in base URL or model names: an incomplete AI setup stops the API here, with a message that says what to write.
        const problems = aiEnvProblems(env);
        return problems.length ? helpers.message({ custom: aiEnvMessage(problems) }) : env;
      }),
      validationOptions: { abortEarly: true },
    }),
    ThrottlerModule.forRoot([
      {
        ttl: Number(process.env.THROTTLE_TTL_MS) || 60000,
        limit: Number(process.env.THROTTLE_LIMIT) || 60,
      },
    ]),
    PrismaModule,
    CampaignsModule,
    LeadsModule,
    AnalyticsModule,
    ScraperModule,
    AiModule,
    SettingsModule,
    ExportModule,
    AuthModule,
    WorkspaceModule,
    MessagingModule,
    MarketingModule,
    EmailModule,
    EntitlementsModule,
    OnboardingProvisioningModule,
  ],
  controllers: [AppController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
