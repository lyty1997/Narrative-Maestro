/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按轮生成独立数据服务的 Compose 配置，限定本地镜像和回环端口，核对回收范围。
 */
import { randomBytes } from "node:crypto";
import { guard, resources } from "./lab.ts";

// 与 deploy/docker-compose.dev.yml 同步。专用引擎按清单摘要核验离线镜像。
export const images = {
  postgres: "604aaf55baf4c566ac4bffa10b11dc3e3baeceed35f99d4402609c8924772ea4",
  valkey: "de31910896150d5e754a07d57d227cfdde4e258ddd0d1aa4607f2d2f95843715",
  gitea: "c7953964c6e8fe532cf7fc3f3efdea1d0b161d7859c47e04f5e05489d494dea0"
} as const;
export type Service = keyof typeof images;
export const services = ["postgres", "valkey", "gitea"] as const;
export const marker = "org.narrative-maestro.lab.run";
export function tag(service: Service) {
  return "nm348/" + service + ":" + images[service];
}
export function checkOwnership(run: string, labels: Record<string, string>) {
  guard(
    /^[0-9a-f]{24}$/u.test(run) &&
      labels[marker] === run &&
      labels["com.docker.compose.project"] === "nm348-" + run
  );
}
export function dataPlan(run: string, ports: Record<Service, number>) {
  const db = resources(run).database;
  const labels = { [marker]: run };
  const secrets = { postgres: randomBytes(32).toString("hex"), valkey: randomBytes(32).toString("hex") };
  guard(new Set(Object.values(ports)).size === 3);
  function settings(name: Service, target: number, check: string) {
    const port = ports[name];
    guard(Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 43627);
    return {
      image: tag(name),
      pull_policy: "never",
      labels,
      ports: [{ host_ip: "127.0.0.1", published: String(port), target, protocol: "tcp" }],
      healthcheck: { test: ["CMD-SHELL", check], interval: "3s", timeout: "4s", retries: 30 }
    };
  }
  const spec = {
    name: "nm348-" + run,
    services: {
      postgres: {
        ...settings("postgres", 5432, "pg_isready -U nm_fixture -d " + db),
        environment: { POSTGRES_USER: "nm_fixture", POSTGRES_DB: db, POSTGRES_PASSWORD: secrets.postgres },
        volumes: ["pg:/var/lib/postgresql/data"]
      },
      valkey: {
        ...settings("valkey", 6379, "valkey-cli ping | grep -qx PONG"),
        environment: { VALKEYCLI_AUTH: secrets.valkey },
        command: [
          "sh",
          "-ec",
          'printf "requirepass %s\\n" "$$VALKEYCLI_AUTH" | exec valkey-server - --maxmemory 96mb --maxmemory-policy noeviction --appendonly no --save ""'
        ],
        volumes: ["cache:/data"]
      },
      gitea: {
        ...settings("gitea", 3000, "wget -q --spider http://127.0.0.1:3000/api/healthz"),
        environment: {
          GITEA__database__DB_TYPE: "sqlite3",
          GITEA__server__ROOT_URL: "http://127.0.0.1:" + String(ports.gitea) + "/",
          GITEA__server__DISABLE_SSH: "true",
          GITEA__service__DISABLE_REGISTRATION: "true",
          GITEA__security__INSTALL_LOCK: "true"
        },
        volumes: ["repos:/var/lib/gitea", "config:/etc/gitea"]
      }
    },
    volumes: { pg: { labels }, cache: { labels }, repos: { labels }, config: { labels } },
    networks: { default: { labels } }
  };
  return { db, spec, secrets };
}
