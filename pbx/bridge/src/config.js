// The environment (.env next to docker-compose.yml) and where things lie.

const need = (env, name) => { if (!env[name]) throw new Error(`В .env нет ${name}`); return env[name] }

export function loadConfig(env = process.env) {
  const data = env.DATA_DIR || '/data', shared = env.SHARED_DIR || '/shared'
  return {
    // the three lines of the connection code from the CRM
    crmUrl: need(env, 'CRM_URL').replace(/\/+$/, ''), tenant: need(env, 'CRM_SCHOOL'), secret: need(env, 'CRM_SECRET'),
    domain: need(env, 'PBX_DOMAIN'), turnSecret: need(env, 'TURN_SECRET'),
    ami: { host: '127.0.0.1', port: Number(env.AMI_PORT || 5038), secret: need(env, 'AMI_SECRET') },
    agiPort: Number(env.AGI_PORT || 4573), httpPort: Number(env.HTTP_PORT || 8090),
    wsUrl: env.WS_URL || `wss://${env.PBX_DOMAIN}/ws`,
    turnPort: Number(env.TURN_PORT || 3478),
    trunk: !!env.TRUNK_HOST, trunkRegisters: !!env.TRUNK_USER && env.TRUNK_REGISTER !== 'no', trunkFormat: env.TRUNK_FORMAT || '998',
    dirs: { data, shared, conf: `${shared}/conf`, rec: `${shared}/rec`, sounds: `${shared}/sounds`, hold: `${shared}/hold`, recordings: `${data}/recordings`, outbox: `${data}/outbox` },
  }
}
