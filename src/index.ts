import type { Core } from '@strapi/strapi';
import fetch from 'node-fetch';
import admin from 'firebase-admin';

const lastTriggered: Record<string | number, string> = {};

// Sem isso uma falha do dispatch (ex.: token vencido) só aparece no log e o
// app fica dias sem atualizar sem ninguém saber. Um e-mail a cada 6h no máximo.
const ALERT_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastAlertAt = 0;

async function alertDispatchFailure(strapi: Core.Strapi, detail: string) {
  const to = process.env.ALERT_EMAIL;
  if (!to) {
    strapi.log.warn('[alert] ALERT_EMAIL não configurado, sem alerta por e-mail.');
    return;
  }

  const now = Date.now();
  if (now - lastAlertAt < ALERT_INTERVAL_MS) return;
  lastAlertAt = now;

  try {
    await strapi.plugin('email').service('email').send({
      to: to.split(',').map((s) => s.trim()).filter(Boolean),
      subject: '[Undershows CMS] Falha ao disparar o rebuild do app',
      text:
        `O CMS não conseguiu disparar o rebuild do site (${process.env.GITHUB_OWNER}/${process.env.GITHUB_REPO}).\n\n` +
        `${detail}\n\n` +
        'Enquanto isso não for corrigido, o que for publicado no CMS só aparece no app no build agendado diário.\n' +
        'Um 401 normalmente é o GITHUB_TOKEN vencido: gere outro e troque no .env do servidor.\n\n' +
        'Próximo alerta em no mínimo 6h, se a falha continuar.',
    });
    strapi.log.info(`[alert] E-mail de falha do dispatch enviado para ${to}.`);
  } catch (err) {
    strapi.log.error('[alert] Erro ao enviar e-mail de alerta:', err);
  }
}

async function triggerGithub(strapi: Core.Strapi) {
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  const eventType = process.env.GITHUB_EVENT_TYPE || 'rebuild_site';

  strapi.log.info(
    `[triggerGithub] GITHUB_OWNER=${owner || '<vazio>'} GITHUB_REPO=${repo || '<vazio>'} GITHUB_TOKEN=${
      token ? 'SET' : 'MISSING'
    } EVENT_TYPE=${eventType}`
  );

  if (!owner || !repo || !token) {
    strapi.log.error('GITHUB_* env vars não configuradas, não vou disparar build.');
    await alertDispatchFailure(strapi, 'Variáveis GITHUB_OWNER/GITHUB_REPO/GITHUB_TOKEN ausentes no .env.');
    return;
  }

  const url = `https://api.github.com/repos/${owner}/${repo}/dispatches`;
  strapi.log.info(`[triggerGithub] Chamando ${url}`);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ event_type: eventType }),
    });

    strapi.log.info(`[triggerGithub] GitHub respondeu status=${res.status}`);

    if (!res.ok) {
      const text = await res.text();
      strapi.log.error(
        `[triggerGithub] Erro ao chamar GitHub Actions: ${res.status} - ${text}`
      );
      await alertDispatchFailure(
        strapi,
        `GitHub respondeu ${res.status}: ${text.slice(0, 500)}`
      );
    } else {
      strapi.log.info(
        '[triggerGithub] GitHub Actions disparado com sucesso (repository_dispatch).'
      );
    }
  } catch (err) {
    strapi.log.error('[triggerGithub] Erro ao chamar GitHub Actions:', err);
    await alertDispatchFailure(strapi, `Erro de rede ao chamar o GitHub: ${String(err)}`);
  }
}

function shouldTriggerOnce(event: any, strapi: Core.Strapi): boolean {
  const { result } = event;
  const id = result?.id;
  const publishedAt = result?.publishedAt;
  const updatedAt = result?.updatedAt;

  // se não estiver publicado, nem pensa em build
  if (!publishedAt) {
    strapi.log.info(
      `[lifecycles global] id=${id} ainda não publicado (publishedAt vazio), não disparando build.`
    );
    return false;
  }

  if (!id || !updatedAt) {
    strapi.log.warn(
      '[lifecycles global] Sem id ou updatedAt no result, disparando build por segurança.'
    );
    return true;
  }

  const last = lastTriggered[id];

  if (last === updatedAt) {
    strapi.log.info(
      `[lifecycles global] Já disparei build para id=${id} em updatedAt=${updatedAt}, ignorando chamada duplicada.`
    );
    return false;
  }

  lastTriggered[id] = updatedAt;
  return true;
}

function initFirebase() {
  if (admin.apps.length > 0) return;

  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

async function sendWeeklyPushNotification(strapi: Core.Strapi) {
  try {
    initFirebase();

    const tokens = await strapi.db.query('api::fcm-token.fcm-token').findMany({});

    if (tokens.length === 0) {
      strapi.log.info('[push] Nenhum token cadastrado, pulando envio.');
      return;
    }

    const tokenList = tokens.map((t: any) => t.token);

    const response = await admin.messaging().sendEachForMulticast({
      tokens: tokenList,
      notification: {
        title: 'Undershows',
        body: 'Ei! Não esquece de ver os shows do fim de semana! 🤘',
      },
      // Overrides web-only: ícone da marca + abre o site ao clicar. Android ignora.
      webpush: {
        notification: {
          icon: 'https://shows.undershows.com.br/images/icons/icon-192x192-v2.png',
        },
        fcmOptions: {
          link: 'https://shows.undershows.com.br',
        },
      },
    });

    strapi.log.info(
      `[push] Enviado: ${response.successCount} ok, ${response.failureCount} falhas.`
    );

    const invalidTokens: string[] = [];
    response.responses.forEach((r: any, i: number) => {
      if (!r.success) {
        strapi.log.error(`[push] Falha token[${i}]: ${r.error?.code} — ${r.error?.message}`);
        if (r.error?.code === 'messaging/registration-token-not-registered') {
          invalidTokens.push(tokenList[i]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      await strapi.db.query('api::fcm-token.fcm-token').deleteMany({
        where: { token: { $in: invalidTokens } },
      });
      strapi.log.info(`[push] Removidos ${invalidTokens.length} tokens inválidos.`);
    }
  } catch (err) {
    strapi.log.error('[push] Erro ao enviar push notification:', err);
  }
}

export default {
  register() {},

  bootstrap({ strapi }: { strapi: Core.Strapi }) {
    strapi.log.info('🔍 ENV DEBUG', {
      GITHUB_OWNER: process.env.GITHUB_OWNER,
      GITHUB_REPO: process.env.GITHUB_REPO,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ? 'SET' : 'MISSING',
      GITHUB_EVENT_TYPE: process.env.GITHUB_EVENT_TYPE,
      NODE_ENV: process.env.NODE_ENV,
    });

    // Toda sexta às 11h no horário de Brasília. tz explícito pra não depender
    // do TZ do container (evita a confusão UTC x horário local).
    strapi.cron.add({
      weeklyPush: {
        task: async () => {
          strapi.log.info('[push] Disparando push notification semanal...');
          await sendWeeklyPushNotification(strapi);
        },
        options: { rule: '0 11 * * 5', tz: 'America/Sao_Paulo' },
      },
    });

    strapi.log.info('🔥 Registrando lifecycle global para api::show.show');

    strapi.db.lifecycles.subscribe({
      models: ['api::show.show'],

      async afterCreate(event) {
        const { result } = event;
        strapi.log.info(
          `[lifecycles global] afterCreate(show) id=${result?.id} publishedAt=${result?.publishedAt} updatedAt=${result?.updatedAt}`
        );

        if (shouldTriggerOnce(event, strapi)) {
          strapi.log.info(
            '[lifecycles global] afterCreate => registro publicado, disparando triggerGithub()'
          );
          await triggerGithub(strapi);
        }
      },

      async afterUpdate(event) {
        const { result } = event;
        strapi.log.info(
          `[lifecycles global] afterUpdate(show) id=${result?.id} publishedAt=${result?.publishedAt} updatedAt=${result?.updatedAt}`
        );

        if (shouldTriggerOnce(event, strapi)) {
          strapi.log.info(
            '[lifecycles global] afterUpdate => registro publicado, disparando triggerGithub()'
          );
          await triggerGithub(strapi);
        }
      },

      async afterDelete(event) {
        const { result } = event;
        strapi.log.info(
          `[lifecycles global] afterDelete(show) id=${result?.id}, disparando triggerGithub()`
        );

        await triggerGithub(strapi);
      },
    });
  },
};
