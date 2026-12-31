import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { createHttpCorsOptions } from './common/cors.config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  const trustProxy = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (
    trustProxy === 'true' ||
    trustProxy === '1' ||
    (!trustProxy && process.env.NODE_ENV === 'production')
  ) {
    app.set('trust proxy', 1);
  }

  app.use(helmet());
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableCors(createHttpCorsOptions());

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`🚀 API Server running on http://localhost:${port}`);
}
void bootstrap();
