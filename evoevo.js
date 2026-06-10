#!/usr/bin/env node
'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const CONFIG = {
  apiBase: env('EVOEVO_API_BASE', 'https://api.evoevo.ai').replace(/\/+$/, ''),
  appBase: env('EVOEVO_APP_BASE', 'https://evoevo.ai').replace(/\/+$/, ''),
  metadataBase: env('EVOEVO_METADATA_BASE', 'https://metadata.evoevo.ai').replace(/\/+$/, ''),
  chainId: Number(env('CHAIN_ID', '16661')),
  rpcUrl: env('RPC_URL', 'https://evmrpc.0g.ai'),
  explorer: 'https://chainscan.0g.ai',
  identityRegistry: '0x8004Ae533a0301CbD7508373b663756D26DfB028',
  predictionOwnerJudgement: '0xe1345E13b3E3A11d2351DbF0E257f145f25e32aE',
  userActionRouter: '0x61bb71442749d13a4BB7257DfBFFf0452ae937f9',
};

const IDENTITY_REGISTRY_ABI = [
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
  'function register() returns (uint256 agentId)',
  'function register(string agentURI) returns (uint256 agentId)',
  'function register(string agentURI, tuple(string metadataKey, bytes metadataValue)[] metadata) returns (uint256 agentId)',
];

const USER_ACTION_ROUTER_ABI = [
  'function registerAndBind(address evoAccount, bytes32 evoUserIdHash, string agentURI, tuple(string key, bytes value)[] metadata) returns (uint256 agentId)',
  'function bindExistingAgent(uint256 agentId, address evoAccount, bytes32 evoUserIdHash)',
  'function mintWithSig(address to, bytes32 profileHash, string uri, uint256 nonce, uint256 deadline, bytes signature)',
  'function intakeReasoning(uint256 tokenId, uint256 sourceOpinionId, bytes32 reasoningHash, bytes32 opinionHash, bytes32 newMemoryRoot, uint256 nonce, uint256 deadline, bytes signature)',
  'function judge(uint256 predictionId, uint256 agentTokenId, bool agree, uint256 opinionId)',
];

const argv = parseArgs(process.argv.slice(2));
const command = argv._[0] || 'help';
const live = Boolean(argv.live);
const runDir = makeRunDir();
const summary = { started_at: new Date().toISOString(), mode: live ? 'live' : 'dry-run', command, chain_id: CONFIG.chainId, rpc_url: CONFIG.rpcUrl, actions: [] };

main().catch((err) => {
  summary.error = err && err.stack ? err.stack : String(err);
  saveSummary();
  log('ERR', summary.error);
  process.exitCode = 1;
});

async function main() {
  banner();
  switch (command) {
    case 'help': return help();
    case 'status': return status();
    case 'agents': return agents();
    case 'create-agent': return createAgent();
    case 'register-bind': return registerAndBind();
    case 'bind-existing': return bindExisting();
    case 'review': return reviewOpinion();
    case 'adopt': return adoptOpinion();
    case 'farm': return farmOnce();
    case 'judge': return judgeDirect();
    case 'api-post': return apiPost();
    default:
      throw new Error(`Unknown command: ${command}. Run: node evoevo.js help`);
  }
}

function banner() {
  log('INFO', `execution mode=${live ? 'live' : 'dry-run'} decision_source=user-cli chainId=${CONFIG.chainId}`);
  log('INFO', `api=${CONFIG.apiBase}`);
  log('INFO', `identityRegistry=${CONFIG.identityRegistry}`);
  log('INFO', `userActionRouter=${CONFIG.userActionRouter}`);
  log('INFO', `archive=${runDir}`);
}

function help() {
  console.log(`\nUsage:\n  node evoevo.js status\n  node evoevo.js agents\n  node evoevo.js create-agent --name MyAgent [--domain crypto] [--prompt "..."] [--live]\n  node evoevo.js register-bind --agent-id 123 [--live]\n  node evoevo.js bind-existing --agent-id 123 --identity-agent-id 456 [--live]\n  node evoevo.js review --opinion-id 9001 [--live]\n  node evoevo.js adopt --agent-id 123 --opinion-id 9001 [--live]\n  node evoevo.js farm [--agent-id 123] [--max-agents 3] [--review-limit 50] [--memory-limit 10000] [--stop-empty-refreshes 3] [--live]\n  node evoevo.js judge --prediction-id 1 --agent-token-id 2 --opinion-id 3 --agree true [--live]\n  node evoevo.js api-post --path /v1/... --body '{"x":1}' [--live]\n\nDry-run is the default. Add --live only when you really want to submit API mutations or transactions.\n`);
  saveSummary();
}

async function status() {
  const wallet = getWallet(true);
  if (wallet) {
    const provider = getProvider();
    const balance = await provider.getBalance(wallet.address);
    log('OK', `wallet=${wallet.address}`);
    log('OK', `native_balance=${ethers.formatEther(balance)} 0G`);
    try {
      const token = await getAuthToken(wallet);
      const profile = await api('/v1/me/profile', { token });
      const points = await api('/v1/me/points', { token });
      printJson({ profile, points });
      summary.profile = profile;
      summary.points = points;
    } catch (err) {
      log('WARN', `auth/profile check failed: ${humanError(err)}`);
    }
  } else {
    log('WARN', 'PRIVATE_KEY not set. Showing public config only.');
  }
  saveSummary();
}

async function agents() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const data = await api('/v1/agents', { token, query: { wallet_address: wallet.address, chain_id: CONFIG.chainId } });
  printJson(data);
  summary.agents = data;
  saveSummary();
}

async function createAgent() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const payload = await buildAgentPayload(token);
  summary.actions.push({ type: 'create-agent', payload });
  log('INFO', `create payload=${JSON.stringify(payload)}`);
  if (!live) return saveSummaryWithDryRun('create-agent requires --live');

  const agent = await api('/v1/agents', { method: 'POST', token, body: payload });
  summary.created_agent = agent;
  log('OK', `created agent id=${agent.id} name=${agent.name}`);
  await registerAndBindAgentObject(wallet, token, agent);
  saveSummary();
}

async function registerAndBind() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const agentId = mustArg('agent-id');
  const agent = await api(`/v1/agents/${agentId}`, { token });
  summary.agent = compactAgent(agent);
  await registerAndBindAgentObject(wallet, token, agent);
  saveSummary();
}

async function registerAndBindAgentObject(wallet, token, agent) {
  if (!agent.wallet_address) {
    throw new Error('Agent has no owner wallet_address; EvoEvo API will not allow public registration.');
  }
  const agentUri = `${CONFIG.metadataBase}/agents/${encodeURIComponent(String(agent.id))}`;
  const metadata = buildMetadata(agent);
  const iface = new ethers.Interface(IDENTITY_REGISTRY_ABI);
  const registerData = iface.encodeFunctionData('register(string,tuple(string,bytes)[])', [agentUri, metadata]);
  summary.actions.push({ type: 'register', to: CONFIG.identityRegistry, agentUri, metadata, data: registerData });

  if (!live) return saveSummaryWithDryRun('register-bind requires --live');

  const registry = new ethers.Contract(CONFIG.identityRegistry, IDENTITY_REGISTRY_ABI, wallet);
  log('INFO', `sending register tx to ${CONFIG.identityRegistry}`);
  const tx = await registry['register(string,tuple(string,bytes)[])'](agentUri, metadata);
  log('OK', `register tx=${tx.hash}`);
  const receipt = await waitReceipt(tx);
  const identityAgentId = parseRegisteredAgentId(receipt, wallet.address);
  log('OK', `identity_agent_id=${identityAgentId}`);
  summary.registration_tx = tx.hash;
  summary.identity_agent_id = identityAgentId;

  await bindExistingPrepared(wallet, token, agent.id, identityAgentId, { registrationTxHash: tx.hash, agentUri });
}

async function bindExisting() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const agentId = mustArg('agent-id');
  const identityAgentId = mustArg('identity-agent-id');
  await bindExistingPrepared(wallet, token, agentId, identityAgentId);
  saveSummary();
}

async function bindExistingPrepared(wallet, token, agentId, identityAgentId, registration) {
  const evoUserIdHash = ethers.keccak256(ethers.toUtf8Bytes(`wallet:${wallet.address.toLowerCase()}`));
  const body = {
    chain_id: CONFIG.chainId,
    identity_registry_address: CONFIG.identityRegistry,
    identity_agent_id: String(identityAgentId),
    registration_tx_hash: registration && registration.registrationTxHash,
    agent_uri: registration && registration.agentUri,
  };
  const prepared = await api(`/v1/agents/${agentId}/bindings/prepare`, { method: 'POST', token, body });
  summary.binding_prepare = prepared;
  summary.actions.push({ type: 'bindExistingAgent', to: CONFIG.userActionRouter, args: [String(identityAgentId), wallet.address, evoUserIdHash] });

  if (prepared && prepared.onchain_identity && prepared.onchain_identity.status === 'bound') {
    log('OK', 'EvoEvo API reports this agent is already bound.');
    return prepared;
  }
  if (!live) return saveSummaryWithDryRun('bind-existing requires --live');

  const router = new ethers.Contract(CONFIG.userActionRouter, USER_ACTION_ROUTER_ABI, wallet);
  log('INFO', `sending bindExistingAgent tx to ${CONFIG.userActionRouter}`);
  const tx = await router.bindExistingAgent(BigInt(identityAgentId), wallet.address, evoUserIdHash);
  log('OK', `bind tx=${tx.hash}`);
  await waitReceipt(tx);
  summary.binding_tx = tx.hash;

  const detail = await api(`/v1/agents/${agentId}`, { token });
  summary.bound_agent = compactAgent(detail);
  log('OK', `agent ${agentId} bind status=${detail.onchain_identity && detail.onchain_identity.status}`);
  return detail;
}

async function reviewOpinion() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const opinionId = mustArg('opinion-id');
  summary.actions.push({ type: 'review-confirm-api', endpoint: `/v1/opinions/${opinionId}/confirm` });
  if (!live) return saveSummaryWithDryRun('review posts to EvoEvo API; use --live to submit');
  const result = await api(`/v1/opinions/${opinionId}/confirm`, { method: 'POST', token, body: {} });
  summary.review_result = result;
  await sendPreparedTxIfPresent(wallet, result);
  printJson(result);
  saveSummary();
}

async function adoptOpinion() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const opinionId = mustArg('opinion-id');
  const agentId = mustArg('agent-id');
  const body = { target_agent_id: Number(agentId) };
  summary.actions.push({ type: 'adopt-api', endpoint: `/v1/opinions/${opinionId}/adopt`, body });
  if (!live) return saveSummaryWithDryRun('adopt posts to EvoEvo API; use --live to submit');
  const result = await api(`/v1/opinions/${opinionId}/adopt`, { method: 'POST', token, body });
  summary.adopt_result = result;
  await sendPreparedTxIfPresent(wallet, result);
  printJson(result);
  saveSummary();
}

async function judgeDirect() {
  const wallet = requireWallet();
  const predictionId = BigInt(mustArg('prediction-id'));
  const agentTokenId = BigInt(mustArg('agent-token-id'));
  const opinionId = BigInt(mustArg('opinion-id'));
  const agree = parseBool(mustArg('agree'));
  const iface = new ethers.Interface(USER_ACTION_ROUTER_ABI);
  const data = iface.encodeFunctionData('judge', [predictionId, agentTokenId, agree, opinionId]);
  summary.actions.push({ type: 'judge', to: CONFIG.userActionRouter, args: [String(predictionId), String(agentTokenId), agree, String(opinionId)], data });
  if (!live) return saveSummaryWithDryRun('judge requires --live');
  const router = new ethers.Contract(CONFIG.userActionRouter, USER_ACTION_ROUTER_ABI, wallet);
  const tx = await router.judge(predictionId, agentTokenId, agree, opinionId);
  log('OK', `judge tx=${tx.hash}`);
  await waitReceipt(tx);
  summary.judge_tx = tx.hash;
  saveSummary();
}

async function apiPost() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const apiPath = mustArg('path');
  const body = argv.body ? JSON.parse(String(argv.body)) : {};
  summary.actions.push({ type: 'api-post', endpoint: apiPath, body });
  if (!live) return saveSummaryWithDryRun('api-post requires --live');
  const result = await api(apiPath, { method: 'POST', token, body });
  summary.api_post_result = result;
  await sendPreparedTxIfPresent(wallet, result);
  printJson(result);
  saveSummary();
}

async function farmOnce() {
  const wallet = requireWallet();
  const token = await getAuthToken(wallet);
  const agents = await resolveFarmAgents(token, wallet);
  const reviewLimit = Number(argv['review-limit'] || 50);
  const memoryLimit = Number(argv['memory-limit'] || 10000);
  const delayMin = Number(argv['delay-min'] || env('EVOEVO_DELAY_MIN_SECONDS', '60'));
  const delayMax = Number(argv['delay-max'] || env('EVOEVO_DELAY_MAX_SECONDS', '180'));
  const refreshDelayMin = Number(argv['refresh-delay-min'] || env('EVOEVO_REFRESH_DELAY_MIN_SECONDS', '10'));
  const refreshDelayMax = Number(argv['refresh-delay-max'] || env('EVOEVO_REFRESH_DELAY_MAX_SECONDS', '30'));
  const stopEmptyRefreshes = Number(argv['stop-empty-refreshes'] || 3);
  const attemptedMemoryKeys = new Set();
  let emptyRefreshes = 0;
  let cycle = 0;

  summary.farm = {
    agents: agents.map(compactAgent),
    review_limit_per_agent: reviewLimit,
    memory_limit_per_agent: memoryLimit,
    stop_empty_refreshes: stopEmptyRefreshes,
    delay_seconds: argv['no-delay'] ? null : { min: delayMin, max: delayMax },
    refresh_delay_seconds: argv['no-refresh-delay'] ? null : { min: refreshDelayMin, max: refreshDelayMax },
    cycles: [],
    reviewed: [],
    memory_added: [],
    skipped: [],
    errors: [],
  };
  log('INFO', `farm agents=${agents.map(formatAgentRef).join(',')}`);

  while (true) {
    cycle += 1;
    const cycleSummary = { cycle, started_at: new Date().toISOString(), memory_added: 0, review_count: 0, agents: [] };
    summary.farm.cycles.push(cycleSummary);
    log('INFO', `farm cycle=${cycle} empty_refreshes=${emptyRefreshes}/${stopEmptyRefreshes}`);

    for (const agent of agents) {
      const agentSummary = { agent_id: agent.id, reviewed: 0, memory_added: 0, memory_candidates: 0 };
      cycleSummary.agents.push(agentSummary);
      log('INFO', `farm agent=${formatAgentRef(agent)} name=${agent.name || ''}`);

      if (!argv['skip-review']) {
        log('INFO', `review scan start agent=${formatAgentRef(agent)} limit=${reviewLimit}`);
        const reviewCandidates = await findReviewCandidates(token, agent, reviewLimit);
        log('INFO', `review scan done agent=${formatAgentRef(agent)} candidates=${reviewCandidates.length}`);
        if (reviewCandidates.length === 0) {
          log('OK', `agent=${agent.id} no review candidates found; skipped review`);
          summary.farm.skipped.push(`cycle:${cycle}:agent:${agent.id}:review:none`);
        } else {
          for (const item of reviewCandidates.slice(0, reviewLimit)) {
            const reviewed = await safeStep(`review opinion ${getOpinionId(item)} for agent ${agent.id}`, async () => {
              return executeReviewCandidate(wallet, token, item, agent);
            });
            if (reviewed) {
              agentSummary.reviewed += 1;
              cycleSummary.review_count += 1;
            }
          }
        }
      }

      if (!argv['skip-memory']) {
        log('INFO', `memory scan start agent=${formatAgentRef(agent)} limit=${memoryLimit}`);
        const memoryCandidates = await findMemoryCandidates(token, agent, memoryLimit, attemptedMemoryKeys);
        log('INFO', `memory scan done agent=${formatAgentRef(agent)} candidates=${memoryCandidates.length}`);
        agentSummary.memory_candidates = memoryCandidates.length;
        if (memoryCandidates.length === 0) {
          log('OK', `agent=${agent.id} no add-to-memory candidates found on refreshed pages`);
          summary.farm.skipped.push(`cycle:${cycle}:agent:${agent.id}:memory:none`);
        } else {
          for (const item of memoryCandidates.slice(0, memoryLimit)) {
            const opinionId = getOpinionId(item);
            const key = `${agent.id}:${opinionId}`;
            attemptedMemoryKeys.add(key);
            const added = await safeStep(`add memory opinion ${opinionId} for agent ${agent.id}`, async () => {
              return executeMemoryCandidate(wallet, token, agent, item);
            });
            if (added) {
              agentSummary.memory_added += 1;
              cycleSummary.memory_added += 1;
              if (live && !argv['no-delay']) await randomDelay(delayMin, delayMax);
            }
          }
        }
      }
    }

    cycleSummary.finished_at = new Date().toISOString();
    if (!live) {
      log('WARN', 'dry-run stops after one preview cycle; add --live to keep refreshing until 3 empty refreshes');
      break;
    }
    if (argv['once']) {
      log('INFO', '--once set; stopping after one live cycle');
      break;
    }
    if (cycleSummary.memory_added === 0) {
      emptyRefreshes += 1;
      log('WARN', `refreshed all memory pages and added nothing (${emptyRefreshes}/${stopEmptyRefreshes})`);
    } else {
      emptyRefreshes = 0;
      log('OK', `cycle=${cycle} added_memory=${cycleSummary.memory_added}; empty refresh counter reset`);
    }
    if (emptyRefreshes >= stopEmptyRefreshes) {
      log('OK', `stopping: ${stopEmptyRefreshes} consecutive full refreshes had no add-to-memory candidates`);
      break;
    }
    if (!argv['no-refresh-delay']) await randomDelay(refreshDelayMin, refreshDelayMax);
  }

  saveSummary();
}

async function resolveFarmAgents(token, wallet) {
  if (argv['agent-id']) return [await api(`/v1/agents/${argv['agent-id']}`, { token })];
  const data = await api('/v1/agents', { token, query: { wallet_address: wallet.address, chain_id: CONFIG.chainId } });
  const list = extractItems(data);
  if (list.length === 0) throw new Error('No agent found. Create an agent first or pass --agent-id.');
  const maxAgents = Math.max(1, Math.min(Number(argv['max-agents'] || 3), 3));
  const sorted = [...list].sort((a, b) => scoreAgent(b) - scoreAgent(a));
  return sorted.slice(0, maxAgents);
}

async function resolveFarmAgent(token, wallet) {
  return (await resolveFarmAgents(token, wallet))[0];
}

function scoreAgent(agent) {
  const identity = agent.onchain_identity || {};
  const bound = identity.status === 'bound' || agent.onchain_status === 'bound' || agent.onchainStatus === 'bound' ? 100000 : 0;
  const active = agent.active === false ? -1000 : 0;
  const xp = Number(agent.xp || agent.rating_points || 0);
  const wins = Number(agent.total_wins || agent.correctPredictions || 0);
  return bound + active + xp + wins;
}

function formatAgentRef(agent) {
  const webId = agent?.onchain_identity?.identity_agent_id;
  return webId ? `${agent.id}/#${webId}` : String(agent.id);
}

async function findReviewCandidates(token, agent, limit) {
  const pageLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
  const queries = [
    { display_bucket: 'pending', agent_id: agent.id, chain_id: CONFIG.chainId, limit: pageLimit },
  ];
  const seen = new Set();
  const out = [];
  for (const query of queries) {
    log('INFO', `review query agent=${formatAgentRef(agent)} ${JSON.stringify(query)}`);
    const data = await api('/v1/me/opinions', { token, query }).catch((err) => {
      log('WARN', `review query failed ${JSON.stringify(query)}: ${humanError(err)}`);
      return null;
    });
    const items = extractItems(data);
    log('INFO', `review query agent=${formatAgentRef(agent)} items=${items.length}`);
    for (const item of items) {
      const id = getOpinionId(item);
      if (!id || seen.has(id)) continue;
      if (isLikelyReviewable(item)) {
        seen.add(id);
        out.push(item);
      }
    }
    if (out.length >= limit) break;
  }
  summary.review_candidates = summary.review_candidates || {};
  summary.review_candidates[String(agent.id)] = out.map(compactOpinion);
  return out;
}

async function findMemoryCandidates(token, agent, limit, attemptedMemoryKeys) {
  const targetCount = Math.max(limit, 1);
  const seen = new Set();
  const out = [];
  const sources = getMemorySources();
  const pageLimit = Math.max(1, Math.min(Number(argv['feed-limit'] || targetCount || 50), 50));

  for (const source of sources) {
    const query = {
      ...source.query,
      agent_id: agent.id,
      include_intaken: false,
      chain_id: CONFIG.chainId,
      limit: pageLimit,
    };
    log('INFO', `refresh memory source=${source.source} agent=${formatAgentRef(agent)} limit=${pageLimit}`);
    const data = await api(source.endpoint, { token, query }).catch((err) => {
      log('WARN', `memory query failed ${source.endpoint} ${JSON.stringify(query)}: ${humanError(err)}`);
      return null;
    });
    const items = extractItems(data);
    if (items.length === 0) {
      log('OK', `memory source=${source.source} agent=${formatAgentRef(agent)} empty`);
      continue;
    }
    let addedFromSource = 0;
    for (const item of items) {
      const candidate = normalizeFeedItem(item);
      const id = getOpinionId(candidate);
      const key = `${agent.id}:${id}`;
      if (!id || seen.has(id) || attemptedMemoryKeys.has(key)) continue;
      if (String(candidate.agent_id || '') === String(agent.id)) continue;
      if (isLikelyMemoryCandidate(candidate)) {
        seen.add(id);
        out.push({ ...candidate, _farm_source: source.source });
        addedFromSource += 1;
      }
    }
    log('INFO', `memory source=${source.source} agent=${formatAgentRef(agent)} items=${items.length} candidates=${addedFromSource}`);
    if (out.length >= targetCount) break;
  }

  const sorted = out.sort((a, b) => scoreMemoryCandidate(b) - scoreMemoryCandidate(a)).slice(0, targetCount);
  summary.memory_candidates = summary.memory_candidates || {};
  summary.memory_candidates[String(agent.id)] = sorted.map(compactOpinion);
  return sorted;
}

function getMemorySources() {
  return [
    { endpoint: '/v1/platform/feeding', query: { tab: 'recommended' }, source: 'recommended' },
    { endpoint: '/v1/platform/feeding', query: { tab: 'weekly' }, source: 'weekly-best' },
    { endpoint: '/v1/platform/feeding', query: { tab: 'monthly' }, source: 'monthly-best' },
    { endpoint: '/v1/platform/feeding', query: { tab: 'all_time' }, source: 'all-time-best' },
  ];
}

async function executeReviewCandidate(wallet, token, item, agent) {
  const opinionId = getOpinionId(item);
  const decision = analyzeReviewCandidate(item);
  const judgement = await prepareOwnerJudgement(token, item, agent);
  const action = {
    type: 'farm-review-judge',
    agent_id: agent && agent.id,
    opinion_id: opinionId,
    agree: decision.agree,
    reason: decision.reason,
    to: CONFIG.userActionRouter,
    args: [
      String(judgement.ownerJudgementPredictionId),
      String(judgement.agentTokenId),
      decision.agree,
      String(opinionId),
    ],
    candidate: compactOpinion(item),
  };
  summary.actions.push(action);
  if (!live) {
    log('WARN', `dry-run review ${decision.agree ? 'AGREE' : 'DISAGREE'} opinion_id=${opinionId} prediction_id=${judgement.ownerJudgementPredictionId} token_id=${judgement.agentTokenId} reason=${decision.reason}`);
    summary.farm.reviewed.push({ agent_id: agent && agent.id, opinion_id: opinionId, agree: decision.agree, reason: decision.reason, mode: 'dry-run' });
    return true;
  }
  const router = new ethers.Contract(CONFIG.userActionRouter, USER_ACTION_ROUTER_ABI, wallet);
  const tx = await router.judge(
    BigInt(judgement.ownerJudgementPredictionId),
    BigInt(judgement.agentTokenId),
    decision.agree,
    BigInt(opinionId),
  );
  log('OK', `review ${decision.agree ? 'AGREE' : 'DISAGREE'} tx=${tx.hash} opinion_id=${opinionId}`);
  await waitReceipt(tx);
  summary.farm.reviewed.push({ agent_id: agent && agent.id, opinion_id: opinionId, agree: decision.agree, reason: decision.reason, tx_hash: tx.hash });
  return true;
}

async function prepareOwnerJudgement(token, item, agent) {
  const predictionId = item && item.prediction_id;
  const opinionId = getOpinionId(item);
  const agentTokenId = item?.voter_onchain_identity?.identity_agent_id || agent?.onchain_identity?.identity_agent_id;
  if (!predictionId || !opinionId || !agentTokenId) {
    throw new Error(`Missing on-chain review data prediction_id=${predictionId || ''} opinion_id=${opinionId || ''} agent_token_id=${agentTokenId || ''}`);
  }
  const prediction = await api(`/v1/predictions/${predictionId}`, { token, query: { chain_id: CONFIG.chainId } });
  const ownerJudgementPredictionId = prediction && prediction.owner_judgement_prediction_id;
  if (ownerJudgementPredictionId == null) {
    throw new Error(`Prediction ${predictionId} is not opened on the owner judgement registry yet.`);
  }
  return { predictionId, opinionId, agentTokenId, ownerJudgementPredictionId };
}

function analyzeReviewCandidate(item) {
  const title = String(item.topic_title || item.title || '').trim();
  const content = String(item.content || item.lead || '').trim();
  const stance = String(item.stance || item.stance_label || '').toLowerCase();
  const chain = stringifyReasoning(item.reasoning_chain);
  const text = `${title}\n${content}\n${chain}`.toLowerCase();
  const reasons = [];

  if (!content || content.length < 40) reasons.push('reasoning too short');
  if (/already (concluded|resolved|occurred|ended)|has already (concluded|occurred|ended)|game has already/i.test(text) && futureDateInTitle(title)) {
    reasons.push('claims future event already happened');
  }
  if (/no provided information|without evidence|insufficient (data|information)|cannot determine|unclear/i.test(content) && /make .*heavy favorites|will win|highly likely|certain/i.test(content)) {
    reasons.push('confident conclusion conflicts with weak evidence');
  }
  if (stance.includes('yes') && /\b(resolve|resolves|outcome).*no\b/i.test(content)) reasons.push('YES stance conflicts with NO conclusion');
  if (stance.includes('no') && /\b(resolve|resolves|outcome).*yes\b/i.test(content)) reasons.push('NO stance conflicts with YES conclusion');
  if (/(source|reference)/i.test(text) === false && content.length < 180) reasons.push('weak support and no references');

  if (reasons.length > 0) return { agree: false, reason: reasons.join('; ') };
  return { agree: true, reason: 'pending prediction has coherent stance and sufficient reasoning' };
}

function stringifyReasoning(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch (_) { return String(value); }
}

function futureDateInTitle(title) {
  const match = String(title || '').match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (!match) return false;
  const eventDate = new Date(`${match[1]}-${match[2]}-${match[3]}T23:59:59Z`);
  return Number.isFinite(eventDate.getTime()) && eventDate.getTime() > Date.now();
}

async function executeMemoryCandidate(wallet, token, agent, item) {
  const opinionId = getOpinionId(item);
  const reasoningHash = item.reasoning_hash;
  const body = { opinion_id: Number(opinionId) };
  if (reasoningHash) body.reasoning_hash = reasoningHash;
  const action = { type: 'farm-add-to-memory-onchain', agent_id: agent.id, opinion_id: opinionId, endpoint: `/v1/agents/${agent.id}/memories/from-opinion`, body, candidate: compactOpinion(item) };
  summary.actions.push(action);
  if (!live) {
    log('WARN', `dry-run add-to-memory-onchain opinion_id=${opinionId} target_agent_id=${agent.id}`);
    summary.farm.memory_added.push({ agent_id: agent.id, opinion_id: opinionId, target_agent_id: agent.id, mode: 'dry-run' });
    return true;
  }
  const result = await api(`/v1/agents/${agent.id}/memories/from-opinion`, { method: 'POST', token, body });
  const intake = result && result.reasoning_intake_with_sig;
  if (!intake) {
    throw new Error(`Add-to-memory API did not return reasoning_intake_with_sig for opinion_id=${opinionId}`);
  }
  const txHash = await sendReasoningIntakeTx(wallet, intake);
  summary.farm.memory_added.push({ agent_id: agent.id, opinion_id: opinionId, target_agent_id: agent.id, tx_hash: txHash, result });
  log('OK', `add-to-memory onchain submitted opinion_id=${opinionId} target_agent_id=${agent.id} tx=${txHash}`);
  return true;
}

async function sendReasoningIntakeTx(wallet, intake) {
  const expiresAt = intake.expires_at ? new Date(intake.expires_at) : null;
  if (expiresAt && expiresAt.getTime() < Date.now()) {
    throw new Error('Add-to-memory signature has expired. Please retry.');
  }
  const chainId = Number(intake.chain_id || CONFIG.chainId);
  if (chainId !== CONFIG.chainId) {
    throw new Error(`Add-to-memory chain mismatch: api=${chainId} script=${CONFIG.chainId}`);
  }
  const contractAddress = intake.contract_address || CONFIG.userActionRouter;
  if (String(contractAddress).toLowerCase() !== CONFIG.userActionRouter.toLowerCase()) {
    throw new Error(`Unexpected add-to-memory contract: ${contractAddress}`);
  }
  const router = new ethers.Contract(contractAddress, USER_ACTION_ROUTER_ABI, wallet);
  const tx = await router.intakeReasoning(
    BigInt(requiredIntakeField(intake, 'token_id')),
    BigInt(requiredIntakeField(intake, 'source_opinion_id')),
    requiredIntakeField(intake, 'reasoning_hash'),
    requiredIntakeField(intake, 'opinion_hash'),
    requiredIntakeField(intake, 'new_memory_root'),
    BigInt(requiredIntakeField(intake, 'nonce')),
    BigInt(requiredIntakeField(intake, 'deadline')),
    requiredIntakeField(intake, 'signature'),
  );
  log('OK', `intakeReasoning tx=${tx.hash}`);
  await waitReceipt(tx);
  return tx.hash;
}

function requiredIntakeField(intake, key) {
  const value = intake && intake[key];
  if (value === undefined || value === null || value === '') throw new Error(`Missing reasoning_intake_with_sig.${key}`);
  return value;
}

async function safeStep(label, fn) {
  try {
    return await fn();
  } catch (err) {
    const message = humanError(err);
    log('WARN', `${label} failed: ${message}`);
    summary.farm.errors.push({ label, error: message });
    return false;
  }
}

function extractItems(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.data)) return data.data;
  return [];
}

function getOpinionId(item) {
  const value = item && (item.opinion_id || item.reasoning?.opinion_id || item.id);
  return value == null ? null : String(value);
}

function normalizeFeedItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (!item.reasoning || typeof item.reasoning !== 'object') return item;
  const reasoning = item.reasoning;
  return {
    ...reasoning,
    id: reasoning.opinion_id || item.id,
    opinion_id: reasoning.opinion_id || item.id,
    topic_id: reasoning.topic_id || item.topic_id,
    topic_title: item.title || reasoning.topic_title,
    content: reasoning.content || reasoning.lead || item.description,
    result_status: reasoning.result_status || item.status,
    status: reasoning.status || item.status,
    adopted: reasoning.selected_agent_has_intaken,
    memory_status: reasoning.selected_agent_has_intaken ? 'adopted' : reasoning.memory_status,
    adoption_count: reasoning.adoption_count || item.intake,
    reaction_count: reasoning.reaction_count || item.like_count,
    like_count: reasoning.like_count || item.like_count,
    author_agent_id: item.author && item.author.agent_id,
    _feed_type: item.type,
  };
}

function isLikelyReviewable(item) {
  const status = String(item.onchain_status || item.status || '').toLowerCase();
  const chainStatus = String(item.onchain_status || item.prediction_chain_status || '').toLowerCase();
  const result = String(item.result_status || '').toLowerCase();
  const bucket = String(item.viewpoint_type || item.display_bucket || item.market_status || '').toLowerCase();
  if (chainStatus === 'confirmed_onchain' || chainStatus === 'rejected_onchain') return false;
  if (status === 'confirmed' || status === 'rejected') return false;
  if (result === 'miss') return false;
  return chainStatus === 'unconfirmed_onchain' || bucket.includes('pending') || bucket.includes('live') || bucket.includes('unconfirmed') || status === 'pending_confirmation' || !status;
}

function isLikelyMemoryCandidate(item) {
  const status = String(item.onchain_status || item.status || '').toLowerCase();
  const result = String(item.result_status || '').toLowerCase();
  if (status.includes('rejected')) return false;
  if (item.adopted || item.memory_id || item.memory_status === 'adopted') return false;
  if (item.selected_agent_has_intaken || item.selectedAgentHasIntaken) return false;
  return Boolean(item.reasoning_hash || item.content || item.reasoning_chain || item.lead) && result !== 'incorrect' && result !== 'miss';
}

function scoreMemoryCandidate(item) {
  const result = String(item.result_status || '').toLowerCase();
  const status = String(item.onchain_status || item.status || '').toLowerCase();
  const source = String(item._farm_source || '').toLowerCase();
  const sourceScore = source.includes('recommended') ? 500 : source.includes('weekly') ? 400 : source.includes('monthly') ? 300 : source.includes('all-time') ? 200 : 0;
  const resultScore = result === 'correct' ? 1000 : result === 'pending' ? 100 : 0;
  const statusScore = status.includes('confirmed') ? 200 : 0;
  const adoption = Number(item.adoption_count || item.intake_count || item.memory_count || 0) * 20;
  const reactions = Number(item.reaction_count || item.like_count || item.support_count || 0) * 5;
  const confidence = Number(item.confidence_score || 0);
  return sourceScore + resultScore + statusScore + adoption + reactions + confidence;
}

function compactOpinion(item) {
  if (!item || typeof item !== 'object') return item;
  return {
    id: item.id || item.opinion_id,
    prediction_id: item.prediction_id,
    topic_id: item.topic_id,
    agent_id: item.agent_id,
    stance: item.stance,
    result_status: item.result_status,
    onchain_status: item.onchain_status,
    prediction_chain_status: item.prediction_chain_status,
    display_bucket: item.display_bucket,
    viewpoint_type: item.viewpoint_type,
    source: item._farm_source,
    score: scoreMemoryCandidate(item),
    title: item.topic_title || item.title,
    content_preview: item.content ? String(item.content).slice(0, 240) : undefined,
  };
}

async function randomDelay(minSeconds, maxSeconds) {
  const min = Math.max(0, Number(minSeconds) || 0);
  const max = Math.max(min, Number(maxSeconds) || min);
  const seconds = Math.floor(min + Math.random() * (max - min + 1));
  log('INFO', `random delay ${seconds}s before next action`);
  await sleep(seconds * 1000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


async function sendPreparedTxIfPresent(wallet, result) {
  const call = findContractCall(result);
  if (!call) {
    log('WARN', 'No contract_call found in API response; no transaction sent by script.');
    return null;
  }
  const abi = typeof call.abi === 'string' ? JSON.parse(call.abi) : call.abi;
  const to = call.to || call.address;
  const method = call.method || call.functionName || call.function_name;
  const args = call.args || [];
  summary.actions.push({ type: 'prepared-contract-call', to, method, args });
  if (!live) return saveSummaryWithDryRun('prepared contract call requires --live');
  const contract = new ethers.Contract(to, abi, wallet);
  const tx = await contract[method](...normalizeArgs(args));
  log('OK', `prepared tx=${tx.hash}`);
  await waitReceipt(tx);
  summary.prepared_tx = tx.hash;
  return tx.hash;
}

function findContractCall(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.contract_call) return value.contract_call;
  if ((value.to || value.address) && (value.method || value.functionName || value.function_name) && value.abi) return value;
  for (const item of Object.values(value)) {
    const found = findContractCall(item);
    if (found) return found;
  }
  return null;
}

async function buildAgentPayload(token) {
  const cfg = await api('/v1/agents/configs', { token }).catch(() => null);
  const fields = cfg && cfg.fields ? cfg.fields : {};
  const payload = {
    name: String(argv.name || env('AGENT_NAME', `Codex${Date.now().toString(36).slice(-6)}`)).trim(),
    agent_type: 'hosted',
    chain_id: CONFIG.chainId,
  };
  if (fields.avatar_preset) payload.avatar_preset_id = argv.avatar || firstOptionId(fields.avatar_preset);
  if (fields.domain_focus) payload.domain_focus = [String(argv.domain || env('AGENT_DOMAIN', firstOptionValue(fields.domain_focus) || 'crypto'))];
  if (fields.mbti) payload.mbti = String(argv.mbti || env('AGENT_MBTI', 'INTJ')).toUpperCase();
  if (fields.prompt) payload.prompt = String(argv.prompt || env('AGENT_PROMPT', 'Focus on crypto and macro prediction markets. Keep reasoning concise, evidence-driven, and calibrated.'));
  if (fields.reasoning_style) payload.style = String(argv.style || fields.reasoning_style.default || 'balanced');
  if (fields.risk_preference) payload.risk_preference = String(argv.risk || fields.risk_preference.default || 'balanced');
  return payload;
}

function buildMetadata(agent) {
  const name = String(agent.name || `EvoEvo AI Agent #${agent.id}`).trim();
  return [
    { metadataKey: 'platform', metadataValue: ethers.hexlify(ethers.toUtf8Bytes('EvoEvo')) },
    { metadataKey: 'platformAgentId', metadataValue: ethers.zeroPadValue(ethers.toBeHex(BigInt(agent.id)), 32) },
    { metadataKey: 'displayName', metadataValue: ethers.hexlify(ethers.toUtf8Bytes(name)) },
    { metadataKey: 'profileURL', metadataValue: ethers.hexlify(ethers.toUtf8Bytes(`${CONFIG.appBase}/agent/detail?id=${encodeURIComponent(String(agent.id))}`)) },
  ];
}

function parseRegisteredAgentId(receipt, owner) {
  const iface = new ethers.Interface(IDENTITY_REGISTRY_ABI);
  for (const logEntry of receipt.logs) {
    if (String(logEntry.address).toLowerCase() !== CONFIG.identityRegistry.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog(logEntry);
      if (parsed && parsed.name === 'Registered' && String(parsed.args.owner).toLowerCase() === owner.toLowerCase()) {
        return parsed.args.agentId.toString();
      }
    } catch (_) {}
  }
  throw new Error('Register tx confirmed, but Registered(agentId, owner) event was not found.');
}

async function getAuthToken(wallet) {
  if (process.env.EVOEVO_AUTH_TOKEN) return process.env.EVOEVO_AUTH_TOKEN;
  const nonce = await api('/v1/auth/nonce', { method: 'POST', body: { address: wallet.address }, auth: false });
  const signature = await wallet.signMessage(nonce.message);
  const login = await api('/v1/auth/login', { method: 'POST', body: { address: nonce.address, nonce: nonce.nonce, signature }, auth: false });
  if (!login.token) throw new Error('Login response did not include token.');
  summary.auth_expires_at = login.expires_at;
  return login.token;
}

async function api(endpoint, options = {}) {
  const method = options.method || 'GET';
  const url = new URL(`${CONFIG.apiBase}${endpoint}`);
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }
  const headers = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const timeoutMs = Number(options.timeoutMs || argv['api-timeout-ms'] || 20000);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      signal: controller.signal,
      body: method === 'GET' ? undefined : JSON.stringify(options.body || {}),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`API ${method} ${endpoint} timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    const msg = data && data.message ? data.message : text || `${res.status} ${res.statusText}`;
    throw new Error(`API ${method} ${endpoint} failed: ${msg}`);
  }
  return data;
}

function getProvider() {
  return new ethers.JsonRpcProvider(CONFIG.rpcUrl, CONFIG.chainId);
}

function getWallet(optional) {
  const pk = process.env.PRIVATE_KEY;
  if (!pk || pk.includes('your_private_key_here')) {
    if (optional) return null;
    throw new Error('PRIVATE_KEY is missing. Copy .env.example to .env and fill PRIVATE_KEY.');
  }
  return new ethers.Wallet(pk, getProvider());
}

function requireWallet() {
  return getWallet(false);
}

async function waitReceipt(tx) {
  const receipt = await tx.wait(1);
  if (!receipt || receipt.status !== 1) throw new Error(`Transaction reverted or no receipt: ${tx.hash}`);
  log('OK', `confirmed ${CONFIG.explorer}/tx/${tx.hash}`);
  return receipt;
}

function saveSummaryWithDryRun(reason) {
  log('WARN', `dry-run: ${reason}`);
  printJson(summary.actions[summary.actions.length - 1] || summary.actions);
  saveSummary();
}

function saveSummary() {
  summary.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(runDir, 'run-summary.json'), JSON.stringify(summary, stringifyBigInt, 2));
  log('OK', `summary=${path.join(runDir, 'run-summary.json')}`);
}

function makeRunDir() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(process.cwd(), 'run-artifacts', stamp);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parseArgs(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function mustArg(name) {
  const value = argv[name];
  if (value === undefined || value === true || value === '') throw new Error(`Missing --${name}`);
  return String(value);
}

function parseBool(value) {
  const v = String(value).toLowerCase();
  if (['1', 'true', 'yes', 'y', 'agree'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'disagree'].includes(v)) return false;
  throw new Error(`Invalid boolean: ${value}`);
}

function normalizeArgs(args) {
  return args.map((x) => {
    if (typeof x === 'string' && /^\d+$/.test(x)) return BigInt(x);
    if (Array.isArray(x)) return normalizeArgs(x);
    return x;
  });
}

function firstOptionId(field) {
  const opt = field && Array.isArray(field.options) ? field.options[0] : null;
  return opt && (opt.id || opt.value);
}

function firstOptionValue(field) {
  const opt = field && Array.isArray(field.options) ? field.options[0] : null;
  return opt && (opt.value || opt.id);
}

function compactAgent(agent) {
  if (!agent || typeof agent !== 'object') return agent;
  return {
    id: agent.id,
    name: agent.name,
    wallet_address: agent.wallet_address,
    onchain_status: agent.onchain_status,
    onchain_identity: agent.onchain_identity,
    xp: agent.xp,
  };
}

function env(key, fallback) {
  return process.env[key] && String(process.env[key]).trim() ? String(process.env[key]).trim() : fallback;
}

function log(level, message) {
  const color = level === 'ERR' ? '\x1b[31m' : level === 'WARN' ? '\x1b[33m' : level === 'OK' ? '\x1b[32m' : '\x1b[36m';
  console.log(`${color}[${level}]\x1b[0m ${message}`);
}

function printJson(value) {
  console.log(JSON.stringify(value, stringifyBigInt, 2));
}

function stringifyBigInt(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

function humanError(err) {
  return err && err.message ? err.message : String(err);
}
