(function (root) {
    'use strict';
    const INDEXER = 'https://mainnet-idx.algonode.cloud';
    const AGGREGATOR = 'https://hogswap-v3.liquihog.dev';
    const SHARED_API = 'https://api.pact.fi/api/pools';
    const ESCROW_CREATOR = 'XSKED5VKZZCSYNDWXZJI65JM2HP7HZFJWCOBIMOONKHTK5UVKENBNVDEYM';
    const ESCROW_VALIDATOR = 1002541853;
    const AETF = 3581842047, USDC = 31566704, FUSDC = 971384592, HOG = 3178895177, XALGO = 1134696561;
    const MIN_TVL = 50;
    const SHARED_VAULT = '7FSDP27MVWXOUT55I2GNQIEF6OFDFWFJBD3GIZQ4VJHZHXCLFOG2X3PZGM';

    const metadata = new Map([
        [0, Promise.resolve({ decimals: 6, symbol: 'ALGO' })],
        [AETF, Promise.resolve({ decimals: 6, symbol: 'AETF' })],
        [USDC, Promise.resolve({ decimals: 6, symbol: 'USDC' })],
        [FUSDC, Promise.resolve({ decimals: 6, symbol: 'fUSDC' })],
        [HOG, Promise.resolve({ decimals: 6, symbol: 'HOG' })],
        [XALGO, Promise.resolve({ decimals: 6, symbol: 'xALGO' })]
    ]);
    const addressCache = new Map();
    const concentratedCache = new Map();

    async function get(url, optional404 = false) {
        let last;
        for (let attempt = 0; attempt < 3; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            try {
                const res = await fetch(url, { signal: controller.signal });
                if (optional404 && res.status === 404) return null;
                if (!res.ok) {
                    const err = new Error('Data request failed: ' + res.status);
                    err.status = res.status;
                    throw err;
                }
                return await res.json();
            } catch (e) {
                last = e;
                if (e.status && e.status !== 429 && e.status < 500) break;
                if (attempt < 2) await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
            } finally {
                clearTimeout(timer);
            }
        }
        throw last;
    }

    async function mapLimit(items, limit, fn) {
        const out = new Array(items.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await fn(items[i], i);
            }
        }));
        return out;
    }

    function bytes(b64) {
        const s = atob(b64 || '');
        return Uint8Array.from(s, c => c.charCodeAt(0));
    }
    function text(b64) {
        return new TextDecoder().decode(bytes(b64));
    }
    function decode(entries) {
        const out = {};
        for (const kv of entries || []) {
            const k = text(kv.key);
            const v = kv.value || {};
            out[k] = v.type === 1 ? (v.bytes || '') : Number(v.uint || 0);
        }
        return out;
    }
    function uint(b64) {
        const b = bytes(b64);
        if (b.length !== 8) return null;
        return Number(new DataView(b.buffer).getBigUint64(0));
    }

    async function indexerPages(path, field) {
        const out = [];
        let next = '';
        do {
            const d = await get(INDEXER + path + (next ? (path.includes('?') ? '&' : '?') + 'next=' + encodeURIComponent(next) : ''));
            if (!Array.isArray(d[field])) throw new Error('Invalid indexer response');
            out.push(...d[field]);
            next = d['next-token'] || '';
        } while (next);
        return out;
    }

    function asset(id) {
        if (!metadata.has(id)) {
            const p = get(INDEXER + '/v2/assets/' + id).then(d => ({
                decimals: d.asset.params.decimals || 0,
                symbol: d.asset.params['unit-name'] || ('ASA ' + id)
            })).catch(e => { metadata.delete(id); throw e; });
            metadata.set(id, p);
        }
        return metadata.get(id);
    }

    function lpAddress(id, escrow = false) {
        const key = String(id) + ':' + escrow;
        if (!addressCache.has(key)) {
            const p = get(INDEXER + '/v2/assets/' + id).then(d => {
                const p = d.asset.params;
                const address = escrow ? p.reserve : p.creator;
                if (!address) throw new Error('Pool address unavailable');
                return address;
            }).catch(e => { addressCache.delete(key); throw e; });
            addressCache.set(key, p);
        }
        return addressCache.get(key);
    }

    async function sharedDiscovery() {
        const out = [];
        let offset = 0;
        while (true) {
            const d = await get(SHARED_API + '?primary_asset__on_chain_id=' + AETF + '&limit=100&offset=' + offset);
            if (!Array.isArray(d.results)) throw new Error('Invalid pool discovery response');
            out.push(...d.results);
            offset += d.results.length;
            if (offset >= d.count) break;
            if (!d.results.length) throw new Error('Incomplete pool discovery response');
        }
        return out.filter(p => Number(p.primary_asset?.id) === AETF || Number(p.secondary_asset?.id) === AETF)
            .map(p => ({
                source: 'shared', appId: Number(p.on_chain_id || p.id), address: p.on_chain_address,
                apiTvl: Number(p.tvl_usd || 0), fee: p.fee_bps == null ? null : Number(p.fee_bps)
            }));
    }

    async function fallbackIndexer(candidates, includeShared) {
        const add = c => {
            const key = c.escrow ? 'escrow:' + c.address : 'app:' + c.appId;
            if (!candidates.has(key)) candidates.set(key, c);
        };
        const searches = [
            { name: 'AETF-', creator: ESCROW_CREATOR, 'min-round': String(AETF) },
            { name: '-AETF', creator: ESCROW_CREATOR, 'min-round': String(AETF) },
            { name: '/AETF-LH-LP-T0' },
            { name: 'AETF/' }
        ];
        const lists = await Promise.all(searches.map(q => indexerPages('/v2/assets?' + new URLSearchParams({ ...q, limit: '1000' }), 'assets')));
        const unique = new Map();
        for (const a of lists.flat()) unique.set(a.index, a);
        await mapLimit([...unique.values()], 8, async a => {
            const p = a.params || {};
            if (p.creator === ESCROW_CREATOR && p['metadata-hash']) {
                const h = bytes(p['metadata-hash']);
                if (h.length < 16) return;
                const v = new DataView(h.buffer);
                if (Number(v.getBigUint64(0)) === AETF || Number(v.getBigUint64(8)) === AETF) {
                    add({ escrow: true, source: 'escrow', address: p.reserve });
                }
            } else if ((/\/AETF-LH-LP-T0$/.test(p.name || '') || /^AETF\/.*-LH-LP-T0$/.test(p.name || '')) && /-LH-LP-T0$/.test(p.name || '')) {
                const addr = p.creator;
                const rd = a['created-at-round'];
                const txs = await indexerPages('/v2/accounts/' + addr + '/transactions?' + new URLSearchParams({
                    'min-round': String(rd), 'max-round': String(rd), limit: '1000'
                }), 'transactions');
                for (const top of txs) {
                    const stack = [top];
                    while (stack.length) {
                        const t = stack.pop();
                        for (const n of t['inner-txns'] || []) stack.push(n);
                        const ap = t['application-transaction'];
                        if (ap && ap['application-id'] === 0 && t.sender === addr) {
                            if (t['created-application-index']) add({ source: 'stamm', appId: t['created-application-index'], address: addr });
                        }
                    }
                }
                // The creating transaction may list the application at the parent level.
                const found = [...candidates.values()].some(c => c.source === 'stamm' && c.address === addr);
                if (!found) {
                    const ids = new Set();
                    for (const top of txs) {
                        const walk = t => {
                            const ap = t['application-transaction'] || {};
                            if (ap['application-id']) ids.add(ap['application-id']);
                            if (t['created-application-index']) ids.add(t['created-application-index']);
                            (t['inner-txns'] || []).forEach(walk);
                        };
                        walk(top);
                    }
                    for (const id of ids) {
                        const app = await get(INDEXER + '/v2/applications/' + id, true);
                        const s = decode(app?.application?.params?.['global-state']);
                        if (Object.entries(s).some(([k, v]) => /^t[^_]+_la$/.test(k) && Number(v) === a.index)) {
                            add({ source: 'stamm', appId: id, address: addr });
                            break;
                        }
                    }
                    if (![...candidates.values()].some(c => c.source === 'stamm' && c.address === addr)) {
                        throw new Error('Unable to resolve a discovered liquidity pool');
                    }
                }
            }
        });
        if (includeShared) throw new Error('Shared pool discovery unavailable');
    }

    async function concentratedReserves(appId, s) {
        const prev = concentratedCache.get(appId);
        const state = prev || { aetfRaw: 0, backingRaw: 0, seen: new Set(), round: 0, events: [] };
        const params = new URLSearchParams({ 'application-id': String(appId), limit: '1000' });
        if (state.round) params.set('min-round', String(state.round));
        const txs = await indexerPages('/v2/transactions?' + params, 'transactions');
        const vault = Number(s.vault_id);
        const other = Number(s.a) === AETF ? Number(s.b) : Number(s.a);
        for (const top of txs.sort((a, b) => (a['confirmed-round'] - b['confirmed-round']) || ((a['intra-round-offset'] || 0) - (b['intra-round-offset'] || 0)))) {
            if (state.seen.has(top.id)) continue;
            let da = 0, db = 0;
            const change = (id, amount) => {
                if (id === AETF) da += amount;
                else if (id === other) db += amount;
                else throw new Error('Unexpected asset in concentrated pool');
            };
            const walk = (t, active) => {
                const ap = t['application-transaction'] || {};
                active = active || ap['application-id'] === appId;
                if (active && ap['application-id'] === vault) {
                    const args = ap['application-args'] || [];
                    const sel = Array.from(bytes(args[0]), b => b.toString(16).padStart(2, '0')).join('');
                    const n = args.slice(1).map(uint);
                    if (sel === '7da0eaa3') { change(n[0], n[1]); change(n[2], n[3]); }
                    else if (sel === '7864bf12') { change(n[0], -n[1]); change(n[2], -n[3]); }
                    else if (sel === 'e7b7bb26') { change(n[0], n[1]); change(n[2], -n[3]); }
                    else throw new Error('Unknown concentrated pool operation');
                }
                for (const child of t['inner-txns'] || []) walk(child, active);
            };
            walk(top, false);
            state.aetfRaw += da;
            state.backingRaw += db;
            state.seen.add(top.id);
            state.round = Math.max(state.round, top['confirmed-round'] || 0);
            state.events.push({ top, da, db });
        }
        concentratedCache.set(appId, state);
        return state;
    }

    function tierReserves(s) {
        let a = 0, b = 0;
        for (const k of Object.keys(s)) {
            if (/^t[^_]+_ra$/.test(k)) a += Number(s[k] || 0);
            if (/^t[^_]+_rb$/.test(k)) b += Number(s[k] || 0);
        }
        return [a, b];
    }

    async function readPool(c) {
        let aId, bId, aRaw, bRaw, address = c.address, kind, fees = [], spot = null;
        if (c.escrow) {
            const d = await get(INDEXER + '/v2/accounts/' + c.address, true);
            if (!d) {
                // A missing account has no remaining pool reserves.
                return null;
            }
            const local = (d.account['apps-local-state'] || []).find(x => x.id === ESCROW_VALIDATOR);
            const s = decode(local && local['key-value']);
            if (s.asset_1_id === undefined || s.asset_2_id === undefined) throw new Error('Escrow pool state unavailable');
            aId = s.asset_1_id; bId = s.asset_2_id;
            aRaw = s.asset_1_reserves || 0; bRaw = s.asset_2_reserves || 0;
            kind = 'escrow';
            if (s.total_fee_share != null) fees.push(Number(s.total_fee_share));
        } else {
            const d = await get(INDEXER + '/v2/applications/' + c.appId, true);
            if (!d) return null;
            const s = decode(d.application.params['global-state']);
            if (s.asset_a !== undefined && s.asset_b !== undefined && (s.reserve_a !== undefined || s.reserve_b !== undefined)) {
                kind = 'shared-vault';
                aId = Number(s.asset_a); bId = Number(s.asset_b);
                aRaw = Number(s.reserve_a || 0); bRaw = Number(s.reserve_b || 0);
                if (s.swap_fee_bps != null) fees.push(Number(s.swap_fee_bps));
                if (s.weight_a > 0 && s.weight_b > 0 && s.weight_a !== s.weight_b) {
                    c.weightRatio = s.weight_a / s.weight_b;
                }
                if (!address && s.lp_asset) address = await lpAddress(s.lp_asset);
            } else if (s.aa !== undefined && s.ab !== undefined) {
                kind = Number(s.v) <= 1 ? 'stamm-v1' : 'stamm-v2';
                aId = Number(s.aa); bId = Number(s.ab);
                if (s.xa !== undefined && s.xb !== undefined) {
                    aRaw = Number(s.xa); bRaw = Number(s.xb);
                } else {
                    [aRaw, bRaw] = tierReserves(s);
                }
                const lp = Object.entries(s).find(([k, v]) => /^t[^_]+_la$/.test(k) && Number(v) > 0);
                if (!address && lp) address = await lpAddress(lp[1]);
                if (c.fee != null) fees.push(c.fee);
                if (Array.isArray(c.fees)) fees = c.fees;
            } else if (s.a !== undefined && s.b !== undefined && s.current_price !== undefined) {
                kind = 'concentrated';
                aId = Number(s.a); bId = Number(s.b);
                if (s.fee_bps != null) fees.push(Number(s.fee_bps));
                // Reconstruct only pools whose reported value can affect the displayed totals.
                if (c.apiTvl < MIN_TVL && !c.forceHistory) {
                    aRaw = 0; bRaw = 0;
                    c.skippedDust = true;
                } else {
                    const r = await concentratedReserves(c.appId, s);
                    if (aId === AETF) { aRaw = r.aetfRaw; bRaw = r.backingRaw; }
                    else { bRaw = r.aetfRaw; aRaw = r.backingRaw; }
                }
                c.concentratedState = s;
            } else {
                // Legacy shared pools may hold their own custody balances.
                if (c.apiTvl >= MIN_TVL || c.apiTvl === undefined || c.apiTvl === null) {
                    throw new Error('Unsupported liquidity pool format: ' + c.appId);
                }
                return {
                    key: 'app:' + c.appId, kind: 'unsupported-dust', appId: c.appId, address,
                    backingId: c.backingId, aetf: 0, backing: 0, fees: [], reportedTvl: c.apiTvl
                };
            }
        }
        if (aId !== AETF && bId !== AETF) return null;
        if (aId === bId) return null;
        const backingId = aId === AETF ? bId : aId;
        const meta = await asset(backingId);
        const aetfRaw = aId === AETF ? aRaw : bRaw;
        const backingRaw = aId === AETF ? bRaw : aRaw;
        const aetf = aetfRaw / 1e6;
        const backing = backingRaw / Math.pow(10, meta.decimals);
        if (kind === 'concentrated' && c.concentratedState) {
            const detail = c.skippedDust ? null : await get(AGGREGATOR + '/clmm/' + c.appId);
            if (detail && Number(detail.spot_price) > 0) {
                const bPerA = Number(detail.spot_price);
                spot = aId === AETF ? bPerA : 1 / bPerA;
            }
        }
        if (c.weightRatio && aetf > 0 && backing > 0) {
            // Weighted AMM: value ratio equals asset amounts adjusted by weights.
            const aWeighted = (bRaw / Math.pow(10, (await asset(bId)).decimals));
            const bWeighted = (aRaw / Math.pow(10, (await asset(aId)).decimals));
            // Marginal price of one unit of a, in units of b.
            const bPerA = aWeighted > 0 && bWeighted > 0
                ? (aWeighted / bWeighted) * c.weightRatio : null;
            if (bPerA > 0) spot = aId === AETF ? bPerA : 1 / bPerA;
        }
        return {
            key: c.escrow ? 'escrow:' + address : 'app:' + c.appId,
            kind, appId: c.appId || null, address, backingId, symbol: meta.symbol,
            decimals: meta.decimals, aetf, backing, fees, spot,
            pair: backingId === FUSDC ? 'fusdc' : backingId === HOG ? 'hog' : backingId === XALGO ? 'xalgo' : backingId === USDC ? 'usdc' : 'asset-' + backingId
        };
    }

    async function discover() {
        const settled = await Promise.allSettled([
            get(AGGREGATOR + '/assets/' + AETF + '/pools'),
            sharedDiscovery()
        ]);
        const candidates = new Map();
        const add = c => {
            const key = c.escrow ? 'escrow:' + c.address : 'app:' + c.appId;
            candidates.set(key, { ...(candidates.get(key) || {}), ...c });
        };
        const warnings = [];
        if (settled[1].status === 'fulfilled') settled[1].value.forEach(add);

        let aggregateOk = settled[0].status === 'fulfilled' && Array.isArray(settled[0].value.pools);
        if (aggregateOk) {
            await mapLimit(settled[0].value.pools, 8, async p => {
                if (Number(p.asset_a) !== AETF && Number(p.asset_b) !== AETF) return;
                
                const fee = p.fee_bps == null ? null : Number(p.fee_bps);
                const fees = Array.isArray(p.extra?.tiers)
                    ? p.extra.tiers.filter(t => t.active && Number(t.reserve_a) + Number(t.reserve_b) > 0).map(t => Number(t.fee_bps))
                    : (fee == null ? [] : [fee]);
                if (Number(p.dex_kind) === 2) {
                    const address = p.extra?.pool_address || await lpAddress(p.lp_asset_id || p.pool_id, true);
                    add({ escrow: true, source: 'escrow', address, fee });
                } else if (Number(p.dex_kind) === 1 || Number(p.dex_kind) === 17) {
                    add({ source: Number(p.dex_kind) === 1 ? 'stamm' : 'shared', appId: Number(p.pool_id), fee, fees });
                } else {
                    // Only the requested venue families are aggregated.
                }
            });
        } else {
            warnings.push('Aggregator discovery unavailable; used indexer fallback.');
            await fallbackIndexer(candidates, settled[1].status !== 'fulfilled');
        }
        if (settled[1].status !== 'fulfilled') {
            throw new Error('Pool discovery temporarily unavailable');
        }
        const rows = await mapLimit([...candidates.values()].map(c => {
            if (!c.escrow && c.fees && c.fees.length === 0) delete c.fees;
            return c;
        }), 8, readPool);
        return { pools: rows.filter(Boolean), warnings };
    }

    function ratio(p) {
        if (p.spot > 0 && Number.isFinite(p.spot)) return p.spot;
        return p.aetf > 0 && p.backing > 0 ? p.backing / p.aetf : null;
    }
    function stablePrice(id, fusdcPrice) {
        return id === FUSDC ? fusdcPrice : id === USDC ? 1 : null;
    }
    function weighted(rows) {
        let sum = 0, weight = 0;
        for (const r of rows) {
            if (r.price > 0 && r.weight > 0 && Number.isFinite(r.price) && Number.isFinite(r.weight)) {
                sum += r.price * r.weight;
                weight += r.weight;
            }
        }
        return weight > 0 ? sum / weight : null;
    }

    function aggregate(pools, fusdcPrice) {
        const anchors = [];
        for (const p of pools) {
            const stable = stablePrice(p.backingId, fusdcPrice);
            const r = ratio(p);
            if (!(stable > 0) || !(r > 0) || !(p.aetf > 0) || !(p.backing > 0)) continue;
            const price = r * stable;
            const estimated = p.kind === 'concentrated'
                ? p.aetf * price + p.backing * stable
                : 2 * p.backing * stable;
            if (estimated >= MIN_TVL) anchors.push({ price, weight: estimated });
        }
        const price = weighted(anchors);
        if (!(price > 0)) return { price: null, totalTvl: 0, pools: pools.map(p => ({ ...p, included: false, tvl: 0 })), pairs: {}, hog: 0, hogUsd: null, fees: [] };

        const groups = {};
        for (const p of [...pools]) {
            const key = p.pair || ('asset-' + p.backingId);
            if (!groups[key]) groups[key] = [];
            groups[key].push(p);
        }
        const pairs = {};
        const result = [];
        for (const [key, list] of Object.entries(groups)) {
            const stable = stablePrice(list[0].backingId, fusdcPrice);
            const usable = list.filter(p => p.aetf > 0 && p.backing > 0 && ratio(p) > 0);
            const initial = usable.filter(p => {
                const estimate = stable > 0 && p.kind !== 'concentrated'
                    ? 2 * p.backing * stable
                    : 2 * p.aetf * price;
                return estimate >= MIN_TVL || (p.kind === 'concentrated' && p.aetf * price + p.backing * (stable || price * ratio(p)) >= MIN_TVL);
            });
            const backingUsd = stable || (() => {
                const avg = weighted(initial.map(p => ({ price: price / ratio(p), weight: p.aetf * price })));
                return avg;
            })();
            let pairTvl = 0, pairAetf = 0, pairBacking = 0;
            for (const p of list) {
                const unit = backingUsd || 0;
                const tvl = Math.max(0, p.aetf * price + p.backing * unit);
                const included = unit > 0 && p.backing > 0 && p.aetf >= 0 && tvl >= MIN_TVL
                    || (unit > 0 && p.kind === 'concentrated' && tvl >= MIN_TVL);
                result.push({ ...p, tvl, included: !!included });
                if (included) {
                    pairTvl += tvl;
                    pairAetf += p.aetf;
                    pairBacking += p.backing;
                }
            }
            pairs[key] = { backingId: list[0].backingId, symbol: list[0].symbol, tvl: pairTvl, aetf: pairAetf, backing: pairBacking, backingUsd: backingUsd || null };
        }
        return {
            price,
            totalTvl: Object.values(pairs).reduce((s, p) => s + p.tvl, 0),
            pools: result,
            pairs,
            hog: pairs.hog?.backing || 0,
            hogUsd: pairs.hog?.backingUsd || null,
            fees: [...new Set(result.filter(p => p.included).flatMap(p => p.fees || []).filter(f => Number.isFinite(f)))].sort((a, b) => a - b)
        };
    }

    root.AETFPoolData = { discover, aggregate, concentratedReserves, get, decode, AETF, USDC, FUSDC, HOG, XALGO, MIN_TVL, SHARED_VAULT, INDEXER };
})(typeof window !== 'undefined' ? window : globalThis);
