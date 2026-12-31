import { describe, it, mock } from 'node:test'
import { EventEmitter } from 'events'
import { strict as assert } from 'node:assert'

import createSdnController from './index.js'
import { PrivateNetwork } from './private-network/private-network.js'

const noop = () => undefined

// Mimics the xo-server behavior: on reconnection a new Xapi instance is
// created (same pool UUID, same XAPI object $refs)
function createFakeXapi() {
  return {
    objectsFetched: Promise.resolve(),
    pool: { uuid: 'pool-uuid-1' },
    objects: new EventEmitter(),
    call: async () => ['sdn-controller-ca.pem'],
  }
}

function createFakeController() {
  const controller = createSdnController({
    xo: {
      addApiMethods: noop,
      registerRestRoutes: noop,
      getAllXapis: () => [],
      on: noop,
      removeListener: noop,
    },
    getDataDir: async () => '/tmp',
    staticConfig: {},
  })
  controller._installCaCertificateIfNeeded = async () => undefined
  return controller
}

describe('xapi event listeners', () => {
  it('are attached to a new Xapi instance on reconnection', async () => {
    const controller = createFakeController()

    const xapi1 = createFakeXapi()
    await controller._manageXapi(xapi1)
    assert.equal(xapi1.objects.listenerCount('update'), 1)

    // the cleaner detaches the listeners
    controller._handleDisconnectedXapi(xapi1)
    assert.equal(xapi1.objects.listenerCount('update'), 0)

    // a new Xapi instance (same pool UUID, same $refs) is created on
    // reconnection: its objects emitter must be watched again
    const xapi2 = createFakeXapi()
    await controller._manageXapi(xapi2)
    assert.equal(xapi2.objects.listenerCount('update'), 1)
  })

  it('do not leak on repeated connect/disconnect cycles', async () => {
    const controller = createFakeController()
    const xapis = []

    for (let i = 0; i < 3; i++) {
      const xapi = createFakeXapi()
      xapis.push(xapi)
      await controller._manageXapi(xapi)
      controller._handleDisconnectedXapi(xapi)
    }

    for (const xapi of xapis) {
      assert.equal(xapi.objects.listenerCount('update'), 0)
    }
    assert.equal(controller._managedXapis.size, 0)
    assert.equal(controller._xapiCleaners.size, 0)
  })
})
describe('SDN controller reliability', () => {
  it('handles a stale preferred-center host gracefully', async () => {
    const controller = createFakeController()

    const hostUuid = 'stale-host-uuid'
    const networkUuid = 'network-uuid-1'
    const poolUuid = 'pool-uuid-1'
    const xapi = createFakeXapi()

    const staleHost = {
      $ref: `host-ref-${hostUuid}`,
      $id: `host-id-${hostUuid}`,
      uuid: hostUuid,
      name_label: 'stale-host',
      PIFs: [],
      enabled: true,
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
    }

    const testNetwork = {
      $ref: 'network-ref-1',
      $id: 'network-id-1',
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id`, $xapi: xapi },
      name_label: 'test-network',
      other_config: {
        'xo:sdn-controller:private-network-uuid': networkUuid,
        'xo:sdn-controller:preferred-center': hostUuid,
      },
      $xapi: xapi,
      update_other_config: mock.fn(() => Promise.resolve(testNetwork)),
    }

    const xapiObjects = {
      indexes: {
        type: {
          SDN_controller: [{ protocol: 'pssl', address: '', port: 0 }],
          network: [testNetwork],
          host: [staleHost],
        },
      },
    }

    xapi.barrier = async (ref, obj) => obj ?? testNetwork

    xapi.objects = new EventEmitter()
    xapi.objects.indexes = xapiObjects.indexes

    const getObject = mock.fn(() => {
      const error = new Error(`Object not found: ${hostUuid}`)
      error.code = 'object_not_found'
      throw error
    })
    controller._xo = {
      ...controller._xo,
      getObject,
      getXapiObject: () => undefined,
    }

    controller._getOrCreateOvsdbClient = mock.fn(() => undefined)
    controller._getOrCreateOfChannel = mock.fn(() => undefined)

    await assert.doesNotReject(async () => {
      await controller._handleConnectedXapi(xapi)
    }, /Object not found/)

    assert.equal(getObject.mock.calls.length, 1)
    assert.equal(getObject.mock.calls[0].arguments[0], hostUuid)
    assert.equal(getObject.mock.calls[0].arguments[1], 'host')
  })

  it('handles PIF unplugged when center is undefined', async () => {
    const controller = createFakeController()

    const poolUuid = 'pool-uuid-1'
    const hostId = 'host-1'
    const networkId = 'network-1'
    const xapi = createFakeXapi()
    const xapiObjects = {
      indexes: {
        type: {
          network: [
            {
              $ref: 'network-ref-1',
              $id: networkId,
              $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
              name_label: 'test-network',
              other_config: {
                'xo:sdn-controller:private-network-uuid': 'private-network-uuid',
                'xo:sdn-controller:vni': '100',
              },
            },
          ],
          host: [
            {
              $ref: `host-ref-${hostId}`,
              $id: hostId,
              name_label: 'host-1',
              PIFs: ['pif-ref-1'],
              enabled: true,
              $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
            },
          ],
        },
      },
    }

    xapi.objects = new EventEmitter()
    xapi.objects.indexes = xapiObjects.indexes
    xapi.objectsFetched = Promise.resolve()

    const getObject = mock.fn((id, type) => ({
      $ref: 'network-ref-1',
      $id: networkId,
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
      name_label: 'test-network',
      other_config: {
        'xo:sdn-controller:private-network-uuid': 'private-network-uuid',
        'xo:sdn-controller:vni': '100',
      },
    }))

    const getXapiObject = mock.fn(obj => {
      if (obj === undefined) return undefined
      return {
        $ref: obj.$ref,
        $id: obj.$id,
      }
    })

    controller._xo = {
      ...controller._xo,
      getObject,
      getXapiObject,
    }

    await controller._manageXapi(xapi)

    controller.privateNetworks['private-network-uuid'] = {
      uuid: 'private-network-uuid',
      networks: {
        [poolUuid]: {
          $ref: 'network-ref-1',
          $id: networkId,
          $pool: { uuid: poolUuid },
        },
      },
      center: undefined,
    }

    const pif = {
      $ref: 'pif-ref-1',
      $id: 'pif-id-1',
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
      $host: { $ref: `host-ref-${hostId}`, $id: hostId, $pool: { uuid: poolUuid } },
      $network: { $ref: 'network-ref-1', $id: networkId, name_label: 'test-network' },
      currently_attached: false,
      device: 'eth0',
    }

    await assert.doesNotReject(async () => {
      await controller._pifUpdated(pif)
    })
  })

  it('cleans up partial state when addNetwork fails', async () => {
    const controller = createFakeController()

    const networkUuid = 'network-uuid-1'
    const poolUuid = 'pool-uuid-1'
    const networkId = 'network-1'
    const xapi = createFakeXapi()

    const createHost = hostId => ({
      $ref: `host-ref-${hostId}`,
      $id: hostId,
      uuid: hostId,
      name_label: hostId,
      enabled: true,
      $metrics: { live: true },
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id` },
      // both hosts have the bridge, so host-1 is elected center, but no transport PIF: addHost
      // fails on host-2
      $PIFs: [{ network: `network-ref-${networkId}`, currently_attached: true }],
    })
    const host1 = createHost('host-1')
    const host2 = createHost('host-2')

    const testNetwork = {
      $ref: `network-ref-${networkId}`,
      $id: networkId,
      name_label: 'test-network',
      other_config: {
        'xo:sdn-controller:private-network-uuid': networkUuid,
        'xo:sdn-controller:vni': '100',
      },
      $PIFs: [{ $tunnel_access_PIF_of: [{ $transport_PIF: { ip_configuration_mode: 'static', network: 'mgmt' } }] }],
      $pool: { uuid: poolUuid, $ref: `pool-ref-${poolUuid}`, $id: `${poolUuid}-id`, $xapi: xapi },
      $xapi: xapi,
    }

    xapi.objects.indexes = {
      type: {
        SDN_controller: [{ protocol: 'pssl', address: '', port: 0 }],
        network: [testNetwork],
        host: [host1, host2],
      },
    }
    xapi.barrier = async ref => (ref === testNetwork.$ref ? testNetwork : undefined)
    xapi.getRecord = async () => testNetwork

    // OVSDB clients that reset fine; the addNetwork failure comes from the
    // missing transport PIF of host-2, leaving the elected center (host-1) set without
    // being registered in _starCenters
    const ovsdbClient = { resetForNetwork: async () => undefined }
    controller.ovsdbClients = { [host1.$ref]: ovsdbClient, [host2.$ref]: ovsdbClient }

    controller._getOrCreateOvsdbClient = mock.fn(() => undefined)
    controller._getOrCreateOfChannel = mock.fn(() => undefined)

    await assert.doesNotReject(async () => {
      await controller._handleConnectedXapi(xapi)
    })

    assert.equal(controller.privateNetworks[networkUuid], undefined)
    assert.equal(controller._networks.size, 0)
    assert.equal(controller._starCenters.size, 0)
  })
})

describe('VIF traffic rules', () => {
  // a VIF on a host where the XAPI plugin fails to apply (or remove) the rule
  function controllerWithFailingPlugin() {
    const writes = []
    const vif = {
      uuid: 'vif-uuid-1',
      MAC: '00:16:3e:00:00:01',
      $pool: {},
      $VM: { $resident_on: { uuid: 'host-uuid-1' } },
      other_config: {},
      update_other_config: async (key, value) => writes.push([key, value]),
    }
    const controller = createFakeController()
    controller._xo.getObject = () => ({ id: 'vif-1' })
    controller._xo.getXapiObject = () => vif
    controller._setPoolControllerIfNeeded = async () => undefined
    controller._getOrCreateOvsdbClient = () => ({ getOfPortForVif: async () => 7 })
    controller._getOrCreateOfChannel = async () => ({
      addRule: async () => {
        throw new Error('XENAPI_PLUGIN_FAILURE(add-rule)')
      },
      deleteRule: async () => {
        throw new Error('XENAPI_PLUGIN_FAILURE(del-rule)')
      },
    })
    return { controller, writes }
  }
  const rule = { allow: true, direction: 'from/to', ipRange: '192.0.2.0/24', port: 22, protocol: 'TCP', vifId: 'vif-1' }

  it("through the API, a rule the host can't install fails the call and isn't recorded", async () => {
    const { controller, writes } = controllerWithFailingPlugin()

    await assert.rejects(controller._addRule(rule, { strict: true }), /XENAPI_PLUGIN_FAILURE/)
    assert.deepEqual(writes, [])
  })

  it("through the API, a rule the host can't remove fails the call and stays recorded", async () => {
    const { controller, writes } = controllerWithFailingPlugin()

    await assert.rejects(controller._deleteRule(rule, true, { strict: true }), /XENAPI_PLUGIN_FAILURE/)
    assert.deepEqual(writes, [])
  })
})

describe('network traffic rules', () => {
  // a network on a pool where the XAPI plugin fails to apply (or remove) the rule
  function controllerWithFailingPlugin(otherConfig = {}) {
    const writes = []
    const network = {
      $ref: 'OpaqueRef:network-1',
      $PIFs: [{ host: 'host-1' }],
      $pool: {},
      other_config: otherConfig,
      update_other_config: async (key, value) => writes.push([key, value]),
      $xapi: { barrier: async () => network },
    }
    const controller = createFakeController()
    controller._xo.getObject = () => ({ id: 'network-1' })
    controller._xo.getXapiObject = () => network
    controller._setPoolControllerIfNeeded = async () => undefined
    controller._getOrCreateOfChannel = async () => ({
      addNetworkRule: async () => {
        throw new Error('XENAPI_PLUGIN_FAILURE(add-rule)')
      },
      deleteNetworkRule: async () => {
        throw new Error('XENAPI_PLUGIN_FAILURE(del-rule)')
      },
    })
    return { controller, writes }
  }
  const rule = {
    allow: true,
    direction: 'from/to',
    ipRange: '192.0.2.0/24',
    port: 22,
    protocol: 'TCP',
    networkId: 'network-1',
  }
  const recorded = {
    'xo:sdn-controller:of-rules': JSON.stringify([JSON.stringify({ ...rule, networkId: undefined, cookie: '0x1' })]),
  }

  it("through the API, a rule the host can't install fails the call and isn't recorded", async () => {
    const { controller, writes } = controllerWithFailingPlugin()

    await assert.rejects(controller._addNetworkRule(rule, { strict: true }), /XENAPI_PLUGIN_FAILURE/)
    assert.deepEqual(writes, [])
  })

  it("through the API, a rule the host can't remove fails the call and stays recorded", async () => {
    const { controller, writes } = controllerWithFailingPlugin(recorded)

    await assert.rejects(controller._deleteNetworkOfRule(rule, true, { strict: true }), /XENAPI_PLUGIN_FAILURE/)
    assert.deepEqual(writes, [])
  })

  it('applied again on events, an error is logged, not thrown', async () => {
    const { controller } = controllerWithFailingPlugin(recorded)

    await assert.doesNotReject(controller._addNetworkRule(rule))
    await assert.doesNotReject(controller._deleteNetworkOfRule(rule))
  })
})

describe('the list of private networks', () => {
  // Pool A and B share a cross-pool private network, and pool B has an internal network
  function setup() {
    const controller = createFakeController()
    const xapiA = { ...createFakeXapi(), pool: { uuid: 'pool-A' } }
    const xapiB = { ...createFakeXapi(), pool: { uuid: 'pool-B' } }
    const network = (pool, ref) => ({ $ref: ref, $id: ref, $pool: { uuid: pool } })
    const crossPool = {
      uuid: 'cross-pool-uuid',
      center: { $ref: 'host-A1', $pool: { uuid: 'pool-A' } },
      networks: { 'pool-A': network('pool-A', 'net-A'), 'pool-B': network('pool-B', 'net-B') },
    }
    const poolBOnly = {
      uuid: 'pool-B-only-uuid',
      center: { $ref: 'host-B1', $pool: { uuid: 'pool-B' } },
      networks: { 'pool-B': network('pool-B', 'net-B2') },
      electNewCenter: async () => undefined,
    }
    controller.privateNetworks = { [crossPool.uuid]: crossPool, [poolBOnly.uuid]: poolBOnly }
    return { controller, xapiA, xapiB, crossPool }
  }

  it('stays keyed by private network UUID after a pool disconnects', () => {
    const { controller, xapiB, crossPool } = setup()

    controller._handleDisconnectedXapi(xapiB)

    // on reconnection, _handleConnectedXapi looks the network up by its UUID:
    // it must find the existing star, not create a second one
    assert.deepEqual(Object.keys(controller.privateNetworks), ['cross-pool-uuid'])
    assert.equal(controller.privateNetworks['cross-pool-uuid'], crossPool)
    assert.deepEqual(Object.keys(crossPool.networks), ['pool-A'])
  })

  it('stays keyed by private network UUID after a network is removed', async () => {
    const { controller, xapiB } = setup()
    controller._networks.set('net-B2', 'net-B2')

    controller._objectsRemoved(xapiB, { 'net-B2': {} })
    await new Promise(resolve => setImmediate(resolve))

    assert.deepEqual(Object.keys(controller.privateNetworks), ['cross-pool-uuid'])
  })
})

describe('a star when a host goes down', () => {
  const IPS = { h0: '10.0.0.10', h1: '10.0.0.11', h2: '10.0.0.12' }

  // One pool of 3 hosts, h2 is the preferred center. The fake OVSDB clients only record the legs.
  function setup() {
    const controller = createFakeController()
    const xapi = createFakeXapi()
    const hosts = {}
    const legs = {}
    const plugged = []

    const network = { $ref: 'net', $id: 'net', uuid: 'net', $pool: { uuid: xapi.pool.uuid, $xapi: xapi }, $xapi: xapi }
    network.other_config = { 'xo:sdn-controller:vni': '3' }

    for (const [ref, IP] of Object.entries(IPS)) {
      const accessPif = {
        $ref: `${ref}-access`,
        host: ref,
        network: 'net',
        $network: network,
        currently_attached: true,
      }
      const transportPif = { network: 'mgmt', IP, ip_configuration_mode: 'Static' }
      const tunnel = { access_PIF: accessPif.$ref, $transport_PIF: transportPif, set_status: async () => {} }
      accessPif.$tunnel_access_PIF_of = [tunnel]
      const metrics = { $id: `${ref}-metrics`, $ref: `${ref}-metrics`, $type: 'host_metrics', live: true, $xapi: xapi }
      hosts[ref] = {
        $ref: ref,
        $id: ref,
        $type: 'host',
        $pool: network.$pool,
        $xapi: xapi,
        $metrics: metrics,
        metrics: metrics.$ref,
        enabled: true,
        PIFs: [accessPif.$ref],
        $PIFs: [accessPif, transportPif],
      }
      accessPif.$host = hosts[ref]
      accessPif.$pool = network.$pool
      accessPif.$type = 'PIF'

      legs[ref] = new Set()
      controller.ovsdbClients[ref] = {
        host: hosts[ref],
        addInterfaceAndPort: async (network, ip) => {
          // same as the real client: nothing is created without connection or without bridge
          if (!metrics.live || !accessPif.currently_attached) {
            return
          }
          legs[ref].add(ip)
          return 'xapi1'
        },
        resetForNetwork: async () => {
          if (metrics.live) {
            legs[ref].clear()
          }
        },
      }
    }

    network.$PIFs = [hosts.h0.$PIFs[0]]
    xapi.getRecord = async () => network
    xapi.barrier = async ref => hosts[ref]
    xapi.getObjectByRef = ref => Object.values(hosts).find(host => host.PIFs[0] === ref).$PIFs[0]
    xapi.call = async (method, ref) => {
      assert.equal(method, 'PIF.plug')
      plugged.push(ref)
      xapi.getObjectByRef(ref).currently_attached = true
    }
    xapi.objects.indexes = {
      type: {
        host: hosts,
        host_metrics: Object.fromEntries(Object.values(hosts).map(host => [host.metrics, host.$metrics])),
        tunnel: Object.fromEntries(
          Object.values(hosts).map(host => [host.$ref, host.$PIFs[0].$tunnel_access_PIF_of[0]])
        ),
      },
    }

    const privateNetwork = new PrivateNetwork(controller, 'privnet', hosts.h2)
    return { controller, xapi, hosts, legs, network, plugged, privateNetwork }
  }

  const sorted = legs => Object.fromEntries(Object.entries(legs).map(([ref, ips]) => [ref, [...ips].sort()]))

  // Same order as XAPI on a clean shutdown: the host is disabled, then marked as not live
  async function shutDownCenter({ controller, hosts }) {
    hosts.h2.enabled = false
    await controller._hostUpdated(hosts.h2)
    hosts.h2.$metrics.live = false
    await controller._hostMetricsUpdated(hosts.h2.$metrics)
  }

  async function createStar(ctx) {
    // the pool is managed only when its private network is created, not when XO connects to it
    await ctx.controller._manageXapi(ctx.xapi)
    await ctx.privateNetwork.addNetwork(ctx.network)
    assert.deepEqual(sorted(ctx.legs), { h0: [IPS.h2], h1: [IPS.h2], h2: [IPS.h0, IPS.h1] })
  }

  it('elects a new center at once, without a leg to the dead one', async () => {
    const ctx = setup()
    await createStar(ctx)
    await shutDownCenter(ctx)

    assert.equal(ctx.privateNetwork.center.$ref, 'h0')
    assert.deepEqual([...ctx.legs.h0], [IPS.h1])
    assert.deepEqual([...ctx.legs.h1], [IPS.h0])
  })

  it('creates no leg to a dead host when one of its PIFs is updated', async () => {
    const ctx = setup()
    await createStar(ctx)
    await shutDownCenter(ctx)
    // its access PIF stays marked as attached until it boots again
    await ctx.controller._pifUpdated(ctx.hosts.h2.$PIFs[0])

    assert.deepEqual([...ctx.legs.h0], [IPS.h1])
  })

  it('creates no leg to a live host whose access PIF is unplugged', async () => {
    const ctx = setup()
    await createStar(ctx)
    const accessPif = ctx.hosts.h2.$PIFs[0]
    accessPif.currently_attached = false
    await ctx.controller._pifUpdated(accessPif)

    assert.equal(ctx.privateNetwork.center.$ref, 'h0')
    assert.deepEqual([...ctx.legs.h0], [IPS.h1])
  })

  it('adds the host back once it is live and enabled', async () => {
    const ctx = setup()
    await createStar(ctx)
    await shutDownCenter(ctx)

    // At boot, XAPI marks the host as live while it is still disabled, and doesn't plug the access PIF
    ctx.hosts.h2.$PIFs[0].currently_attached = false
    ctx.hosts.h2.$metrics.live = true
    await ctx.controller._hostMetricsUpdated(ctx.hosts.h2.$metrics)
    assert.deepEqual(ctx.plugged, [])

    ctx.hosts.h2.enabled = true
    await ctx.controller._hostUpdated(ctx.hosts.h2)
    assert.deepEqual(ctx.plugged, ['h2-access'])
    // its legs from when it was the center are gone
    assert.deepEqual(sorted(ctx.legs), { h0: [IPS.h1, IPS.h2], h1: [IPS.h0], h2: [IPS.h0] })
  })

  it('adds back a host which stayed enabled', async () => {
    const ctx = setup()
    await createStar(ctx)
    const { $metrics } = ctx.hosts.h2
    $metrics.live = false
    await ctx.controller._hostMetricsUpdated($metrics)
    $metrics.live = true
    await ctx.controller._hostMetricsUpdated($metrics)
    assert.deepEqual(sorted(ctx.legs), { h0: [IPS.h1, IPS.h2], h1: [IPS.h0], h2: [IPS.h0] })
  })
})
