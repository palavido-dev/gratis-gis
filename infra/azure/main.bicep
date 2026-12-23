// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reference deployment of GratisGIS on Azure: one Ubuntu VM that runs the
// normal Docker Compose stack, plus the Azure services around it.
// Guide: docs/cloud/azure.md
//
//   az group create -n gratisgis-test -l eastus2
//   az deployment group create -g gratisgis-test \
//     -f infra/azure/main.bicep -p infra/azure/main.parameters.example.json
//
// What it creates, all in one resource group:
//   - network, NSG (80 and 443 in, nothing else), static public IP
//   - Ubuntu 24.04 LTS VM (trusted launch, SSH key only, managed identity)
//     with a separate data disk that holds Docker's storage
//   - Key Vault (RBAC) that holds the install's secrets
//   - storage account with a private container for database backups
//   - Log Analytics workspace, Azure Monitor Agent, data collection rule
//   - Recovery Services vault with a daily VM backup policy
//   - Azure Bastion (Developer by default) for admin access, no public SSH
//   - optional: a monthly budget alert and a daily auto-shutdown

targetScope = 'resourceGroup'

// ---------- Names and placement ----------

@description('Short lowercase prefix for resource names, letters and digits only.')
@minLength(3)
@maxLength(10)
param namePrefix string = 'gratisgis'

param location string = resourceGroup().location

@description('Tags put on every resource.')
param tags object = {
  app: 'gratisgis'
}

// ---------- Virtual machine ----------

@description('VM size. 4 vCPU and 16 GB is the starting point.')
param vmSize string = 'Standard_D4as_v5'

@description('Disk controller. Newer sizes (the v7 series, for example) only take NVMe and a new subscription may have nothing else open; older sizes only take SCSI. Check docs/cloud/azure.md before the first deploy.')
@allowed(['SCSI', 'NVMe'])
param diskControllerType string = 'SCSI'

@description('Image to start from. The default is the standard Ubuntu 24.04 image. A hardened image (a CIS benchmark image, for example) can go here: it must be Ubuntu 24.04, generation 2 and support trusted launch. See docs/cloud/azure-hardening.md.')
param imagePublisher string = 'Canonical'
param imageOffer string = 'ubuntu-24_04-lts'
param imageSku string = 'server'
param imageVersion string = 'latest'

@description('Marketplace plan, for images that need one (most paid or CIS images do). Leave all three empty for the standard image. You must accept the image terms once per subscription first.')
param imagePlanName string = ''
param imagePlanProduct string = ''
param imagePlanPublisher string = ''

@description('Operating system patching. ImageDefault leaves it to unattended-upgrades on the VM. AutomaticByPlatform lets Azure assess and install patches on its schedule (it can restart the VM).')
@allowed(['ImageDefault', 'AutomaticByPlatform'])
param patchMode string = 'ImageDefault'

@description('With AutomaticByPlatform: patch only inside your own maintenance window, set up in Azure Update Manager (a maintenance configuration assigned to the VM, see docs/cloud/azure-hardening.md). Without a window Azure patches in its own off-peak hours.')
param patchOnCustomerSchedule bool = false

@description('Resource id of a route table to attach to the VM subnet, for example one that sends outbound traffic through your own firewall. Empty attaches none.')
param routeTableId string = ''

@description('Create an Azure Container Registry (Basic) that the VM can pull from with its managed identity, so release images can be mirrored inside your tenant. Off by default.')
param createContainerRegistry bool = false

param adminUsername string = 'gratisadmin'

@description('Public half of the SSH key used to sign in. Password sign-in is off.')
param adminSshPublicKey string

@minValue(64)
param osDiskSizeGB int = 128

@description('Holds Docker storage: Postgres, uploaded files, Keycloak.')
@minValue(64)
param dataDiskSizeGB int = 256

@allowed(['Premium_LRS', 'PremiumV2_LRS', 'StandardSSD_LRS'])
param dataDiskSku string = 'Premium_LRS'

// ---------- Access ----------

@description('Who may reach ports 80 and 443. Internet is needed for phones on cellular. Use a CIDR or service tag.')
param webSourcePrefix string = 'Internet'

@description('Admin access without a public SSH port. developer is free, one session at a time, and only in some regions. basic needs its own subnet and a public IP. none leaves no admin path except what you add.')
@allowed(['developer', 'basic', 'none'])
param bastionMode string = 'developer'

@description('Object ID of the person or group that may write Key Vault secrets (role Key Vault Secrets Officer). Empty to skip.')
param keyVaultAdminObjectId string = ''

@description('Public IP ranges (CIDR) allowed to reach Key Vault and the backup container from outside the VM subnet, for example your office. Empty for none.')
param adminAllowedIpRanges array = []

// ---------- Backups and logs ----------

@description('Days a deleted or overwritten backup blob stays recoverable.')
@minValue(1)
@maxValue(365)
param backupSoftDeleteDays int = 14

@description('Days old versions of backup blobs are kept before the lifecycle rule removes them.')
@minValue(1)
param backupVersionRetentionDays int = 30

@description('Days a copy of a photo or file cannot be changed or deleted, by anyone, once it is in the files container (a time-based immutability policy). 0 sets no policy. The policy is created unlocked; lock it after a test, see docs/cloud/file-backup.md. A deleted file stays in the copy until an administrator removes it, which the policy blocks for this many days, so set it with your data deletion rules in mind.')
@minValue(0)
@maxValue(3650)
param filesRetentionDays int = 30

@description('Daily VM backup time in UTC, as 02:00.')
param vmBackupTimeUtc string = '02:00'

@minValue(7)
@maxValue(365)
param vmBackupRetentionDays int = 14

@description('How often the VM is backed up. daily runs once at vmBackupTimeUtc. every4hours runs six times a day (the shortest the Enhanced policy allows) and keeps six times as many fast-restore snapshots, which costs more. The database has its own continuous backup either way.')
@allowed(['daily', 'every4hours'])
param vmBackupFrequency string = 'daily'

@description('Days the fast-restore snapshots are kept next to the VM, 1 to 30. Older recovery points live in the vault. Snapshots are billed as disk snapshots, so a shorter time costs less.')
@minValue(1)
@maxValue(30)
param vmBackupSnapshotDays int = 2

@description('Vault immutability for VM recovery points. Unlocked blocks deleting or shortening recovery points before they expire, but the setting can still be turned off. Locking it makes it permanent and cannot be undone, so the template never locks it: see docs/cloud/azure.md. Disabled sets nothing.')
@allowed(['Disabled', 'Unlocked'])
param vaultImmutability string = 'Disabled'

@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

@description('Most data the workspace takes in per day, in GB. When it is reached, collection stops until the next day, and that includes sign-in events, so alerts email at 80 percent and when the cap is hit. The cap is only applied when alert contacts are set (alertContactEmails or the budget contacts), so that nobody is left without a warning. -1 turns the cap off. Typical use is far below 1 GB a day; a load test or a debug log level can reach more. At about $2.30 a GB, 2 GB a day is at most about $140 a month.')
@minValue(-1)
param logDailyCapGb int = 2

@description('Collect what the containers print (Keycloak sign-in events, the request log, application errors). Turn off to collect system logs only.')
param collectContainerLogs bool = true

@description('A KQL transformation applied to the syslog stream before it is stored, to keep only what you need and so pay less. The default keeps everything collected. Example that drops one noisy source: source | where ProcessName != "caddy"')
param logTransformKql string = 'source'

@description('Purge protection stops anyone, even an owner, from permanently deleting the vault or its secrets for 90 days. Keep it on for a real install. For a test you tear down and rebuild with the same names, turn it off.')
param keyVaultPurgeProtection bool = true

@description('Put a CanNotDelete lock on the backup storage account and the Recovery Services vault. Deleting either takes the backups with it (including soft-deleted blobs), so removing a lock has to be a separate, deliberate step. Turn off for a test you tear down by deleting the resource group.')
param deleteLocks bool = true

// ---------- Database placement (optional) ----------

@description('Where the database runs. "vm" (the default) keeps Postgres in Docker on the VM, as before. "flexible" creates an Azure Database for PostgreSQL Flexible Server with no public address, reachable only from this virtual network, and the VM then runs everything else. After a "flexible" deployment, follow docs/cloud/external-database.md to set the server up and point the stack at it.')
@allowed(['vm', 'flexible'])
param databaseMode string = 'vm'

@description('Flexible Server compute size, for example Standard_D2ds_v5 (2 vCPU) or Standard_D4ds_v5 (4 vCPU). Used only when databaseMode is "flexible".')
param pgSkuName string = 'Standard_D2ds_v5'

@description('Flexible Server compute tier: Burstable, GeneralPurpose or MemoryOptimized. Match it to pgSkuName.')
@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param pgSkuTier string = 'GeneralPurpose'

@description('Flexible Server storage in GB. It grows by itself and never shrinks.')
@minValue(32)
param pgStorageGB int = 64

@description('PostgreSQL major version. 16 or newer is required to let the administrator create the system login (BYPASSRLS) that multi-organization installs use.')
@allowed(['16', '17'])
param pgVersion string = '17'

@description('Days of point-in-time restore history, 7 to 35. A restore always creates a new server.')
@minValue(7)
@maxValue(35)
param pgBackupRetentionDays int = 14

@description('Keep a second copy of the backups in the paired region. A real decision: it CANNOT be changed after the server exists, so settle it before creating the server you will keep. Off by default; it costs more storage and not every region pairs.')
@allowed(['Enabled', 'Disabled'])
param pgGeoRedundantBackup string = 'Disabled'

@description('Standby in another zone for automatic failover. Doubles the compute cost. Not every region has zones.')
@allowed(['Disabled', 'ZoneRedundant', 'SameZone'])
param pgHighAvailability string = 'Disabled'

@description('Name of the server administrator login. Used once, to run infra/init-external-db.sh, then not at all.')
param pgAdminLogin string = 'gg_pgadmin'

@description('Password of the server administrator login. Required when databaseMode is "flexible". Not stored in Key Vault on purpose: the VM can read the whole vault, and the VM never needs this login.')
@secure()
param pgAdminPassword string = ''

@description('Apply the database settings from docker-compose.prod.yml (planner, memory, logging) as server parameters. The values assume the 2 vCPU, 8 GB size and are the starting point for the trial, not tuned numbers.')
param pgApplyTuning bool = true

@description('Set to true only after the data has been moved to the new database server and the VM database is no longer used (docs/cloud/external-database.md, "Moving an existing install"). Until then, flexible mode keeps the alerts for the VM database backup, so a failing backup is not silent while the VM still holds the data.')
param vmDatabaseRetired bool = false

// ---------- Backup alerts (optional) ----------

@description('Email addresses told when the database backup or the file copy fails or stops reporting. Empty creates no alerts. Defaults to the budget contacts.')
param alertContactEmails array = budgetContactEmails

@description('Alert when the file copy (infra/files-backup.sh) fails, reports a problem, or stops reporting for 30 minutes. Turn off if you do not enable that copy, or the missing report is an alert every time.')
param alertOnFileBackup bool = true

@description('Alert when the database backup on the VM fails, reports a problem, or stops reporting for 30 minutes. Turn off if you do not enable infra/pitr-setup.sh. With databaseMode flexible these alerts stay until vmDatabaseRetired is true; after that the server alerts below replace them.')
param alertOnDatabaseBackup bool = true

// ---------- Cost controls (both optional) ----------

@description('Email addresses for the budget alert. Empty creates no budget.')
param budgetContactEmails array = []

@description('Monthly budget in US dollars. Alerts at 50, 80 and 100 percent of actual spend.')
param budgetAmount int = 150

@description('First day of the month the budget starts, as 2026-12-01. Leave the default to use the current month.')
param budgetStartDate string = '${utcNow('yyyy-MM')}-01'

@description('Shut the VM down every day at this UTC time, as 0300. Empty turns it off. The VM then has to be started by hand. Useful for test installs.')
param autoShutdownTimeUtc string = ''

@description('Where to send the auto-shutdown notice. Empty for none.')
param autoShutdownNotifyEmail string = ''

// ---------- Names ----------

var uniq = uniqueString(resourceGroup().id)
// A cap with nobody to warn would stop sign-in events unseen, so it is
// applied only when there are alert contacts.
var effectiveLogCapGb = empty(alertContactEmails) ? -1 : logDailyCapGb
var vmName = '${namePrefix}-vm'
var kvName = take('${namePrefix}-kv-${uniq}', 24)
var stName = take('${namePrefix}${uniq}', 24)
var backupContainerName = 'pgbackrest'
var filesContainerName = 'portalfiles'
var createBastion = bastionMode != 'none'
var flexible = databaseMode == 'flexible'
var pgServerName = take('${namePrefix}-pg-${uniq}', 63)
// A private DNS zone for a VNet-integrated server must end like this.
var pgDnsZoneName = '${namePrefix}${take(uniq, 6)}.private.postgres.database.azure.com'
var acrName = '${namePrefix}acr${take(uniq, 8)}'

// Built-in role definition IDs.
var roleKeyVaultSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6' // gitleaks:allow
var roleKeyVaultSecretsOfficer = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7' // gitleaks:allow
var roleAcrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d' // gitleaks:allow

var syncScriptB64 = loadFileAsBase64('scripts/gg-secrets-sync.sh')
var seedScriptB64 = loadFileAsBase64('scripts/gg-seed-keyvault.sh')
var unitB64 = loadFileAsBase64('gratisgis-secrets.service')
var guardScriptB64 = loadFileAsBase64('scripts/gg-imds-guard.sh')
var guardUnitB64 = loadFileAsBase64('gratisgis-imds-guard.service')
var guardTimerB64 = loadFileAsBase64('gratisgis-imds-guard.timer')
var guardEarlyB64 = loadFileAsBase64('gratisgis-imds-guard-early.service')
var guardWatchB64 = loadFileAsBase64('gratisgis-imds-watch.service')
var cloudInitTemplate = loadTextContent('cloud-init.yaml')
var cloudInitTokens = [
  { token: '__KEY_VAULT_NAME__', value: kvName }
  { token: '__DATA_DISK_DEVICE__', value: diskControllerType == 'NVMe' ? '/dev/disk/azure/data/by-lun/0' : '/dev/disk/azure/scsi1/lun0' }
  { token: '__SYNC_SCRIPT_B64__', value: syncScriptB64 }
  { token: '__SEED_SCRIPT_B64__', value: seedScriptB64 }
  { token: '__UNIT_B64__', value: unitB64 }
  { token: '__GUARD_SCRIPT_B64__', value: guardScriptB64 }
  { token: '__GUARD_UNIT_B64__', value: guardUnitB64 }
  { token: '__GUARD_TIMER_B64__', value: guardTimerB64 }
  { token: '__GUARD_EARLY_B64__', value: guardEarlyB64 }
  { token: '__GUARD_WATCH_B64__', value: guardWatchB64 }
]
var cloudInit = reduce(cloudInitTokens, cloudInitTemplate, (acc, t) => replace(string(acc), t.token, t.value))

// ---------- Network ----------

resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: '${namePrefix}-nsg'
  location: location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'allow-https'
        properties: {
          priority: 100
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: webSourcePrefix
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '443'
        }
      }
      {
        // Needed for the Let's Encrypt certificate check and the
        // redirect to HTTPS.
        name: 'allow-http'
        properties: {
          priority: 110
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: webSourcePrefix
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '80'
        }
      }
      {
        // The default rules already let the Bastion service reach the VM
        // over the virtual network. This rule blocks every other source,
        // the internet included, from port 22.
        name: 'deny-ssh-from-internet'
        properties: {
          priority: 200
          direction: 'Inbound'
          access: 'Deny'
          protocol: 'Tcp'
          sourceAddressPrefix: 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '22'
        }
      }
    ]
  }
}

// Only the app subnet may reach the database port; the rest of the virtual
// network (the Bastion subnet, any machine added later) may not. Traffic
// inside the db subnet itself (between servers, for high availability) and
// the platform's own rules are left alone.
resource dbNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (flexible) {
  name: '${namePrefix}-db-nsg'
  location: location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'allow-postgres-from-app'
        properties: {
          priority: 100
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: '10.40.1.0/24'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRanges: ['5432', '6432']
        }
      }
      {
        name: 'allow-within-db-subnet'
        properties: {
          priority: 110
          direction: 'Inbound'
          access: 'Allow'
          protocol: '*'
          sourceAddressPrefix: '10.40.2.0/24'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
      {
        // The platform's health probes come from Azure's own address range.
        // The default rule that allows them sits below the deny rule, so
        // allow them here, first.
        name: 'allow-azure-load-balancer'
        properties: {
          priority: 3900
          direction: 'Inbound'
          access: 'Allow'
          protocol: '*'
          sourceAddressPrefix: 'AzureLoadBalancer'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
      {
        name: 'deny-other-virtual-network-sources'
        properties: {
          priority: 4000
          direction: 'Inbound'
          access: 'Deny'
          protocol: '*'
          sourceAddressPrefix: 'VirtualNetwork'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
    ]
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${namePrefix}-vnet'
  location: location
  tags: tags
  properties: {
    addressSpace: {
      addressPrefixes: ['10.40.0.0/16']
    }
    subnets: concat(
      [
        {
          name: 'app'
          properties: {
            addressPrefix: '10.40.1.0/24'
            networkSecurityGroup: { id: nsg.id }
            routeTable: empty(routeTableId) ? null : { id: routeTableId }
            // Lets Key Vault and the backup container accept traffic from
            // this subnet only, over the Azure backbone.
            serviceEndpoints: [
              { service: 'Microsoft.KeyVault' }
              { service: 'Microsoft.Storage' }
            ]
          }
        }
      ],
      flexible
        ? [
            {
              // Only the database server may live here (Azure requires a
              // subnet that is delegated to it).
              name: 'db'
              properties: {
                addressPrefix: '10.40.2.0/24'
                networkSecurityGroup: { id: dbNsg.id }
                delegations: [
                  {
                    name: 'postgres'
                    properties: { serviceName: 'Microsoft.DBforPostgreSQL/flexibleServers' }
                  }
                ]
              }
            }
          ]
        : [],
      bastionMode == 'basic'
        ? [
            {
              name: 'AzureBastionSubnet'
              properties: { addressPrefix: '10.40.255.0/26' }
            }
          ]
        : []
    )
  }
}

resource publicIp 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: '${namePrefix}-ip'
  location: location
  tags: tags
  sku: { name: 'Standard' }
  properties: {
    publicIPAllocationMethod: 'Static'
    publicIPAddressVersion: 'IPv4'
  }
}

resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: '${namePrefix}-nic'
  location: location
  tags: tags
  properties: {
    ipConfigurations: [
      {
        name: 'primary'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: { id: '${vnet.id}/subnets/app' }
          publicIPAddress: { id: publicIp.id }
        }
      }
    ]
  }
}

// ---------- Admin access ----------

resource bastionIp 'Microsoft.Network/publicIPAddresses@2024-05-01' = if (bastionMode == 'basic') {
  name: '${namePrefix}-bastion-ip'
  location: location
  tags: tags
  sku: { name: 'Standard' }
  properties: {
    publicIPAllocationMethod: 'Static'
  }
}

resource bastion 'Microsoft.Network/bastionHosts@2024-05-01' = if (createBastion) {
  name: '${namePrefix}-bastion'
  location: location
  tags: tags
  sku: { name: bastionMode == 'developer' ? 'Developer' : 'Basic' }
  properties: bastionMode == 'developer'
    ? {
        virtualNetwork: { id: vnet.id }
      }
    : {
        ipConfigurations: [
          {
            name: 'bastion-ip'
            properties: {
              subnet: { id: '${vnet.id}/subnets/AzureBastionSubnet' }
              publicIPAddress: { id: bastionIp.id }
            }
          }
        ]
      }
}

// ---------- Data disk ----------

resource dataDisk 'Microsoft.Compute/disks@2024-03-02' = {
  name: '${namePrefix}-data'
  location: location
  tags: tags
  sku: { name: dataDiskSku }
  properties: {
    creationData: { createOption: 'Empty' }
    diskSizeGB: dataDiskSizeGB
    networkAccessPolicy: 'DenyAll'
    publicNetworkAccess: 'Disabled'
  }
}

// ---------- Virtual machine ----------

resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: vmName
  location: location
  // The registry address goes in a tag, not in the first-boot text, so a
  // registry can be added by redeploying over a running VM.
  tags: union(tags, createContainerRegistry ? { 'gg-registry': '${acrName}.azurecr.io' } : {})
  identity: { type: 'SystemAssigned' }
  plan: empty(imagePlanName) ? null : {
    name: imagePlanName
    product: imagePlanProduct
    publisher: imagePlanPublisher
  }
  properties: {
    hardwareProfile: { vmSize: vmSize }
    storageProfile: {
      diskControllerType: diskControllerType
      imageReference: {
        publisher: imagePublisher
        offer: imageOffer
        sku: imageSku
        version: imageVersion
      }
      osDisk: {
        name: '${namePrefix}-os'
        createOption: 'FromImage'
        diskSizeGB: osDiskSizeGB
        deleteOption: 'Delete'
        managedDisk: { storageAccountType: 'StandardSSD_LRS' }
      }
      dataDisks: [
        {
          lun: 0
          name: dataDisk.name
          createOption: 'Attach'
          // The data survives deleting the VM. Delete the disk by hand
          // when you really mean to.
          deleteOption: 'Detach'
          managedDisk: { id: dataDisk.id }
        }
      ]
    }
    osProfile: {
      computerName: vmName
      adminUsername: adminUsername
      customData: base64(cloudInit)
      linuxConfiguration: {
        disablePasswordAuthentication: true
        provisionVMAgent: true
        patchSettings: patchMode == 'AutomaticByPlatform'
          ? {
              patchMode: 'AutomaticByPlatform'
              assessmentMode: 'AutomaticByPlatform'
              automaticByPlatformSettings: {
                bypassPlatformSafetyChecksOnUserSchedule: patchOnCustomerSchedule
                rebootSetting: 'IfRequired'
              }
            }
          : null
        ssh: {
          publicKeys: [
            {
              path: '/home/${adminUsername}/.ssh/authorized_keys'
              keyData: adminSshPublicKey
            }
          ]
        }
      }
    }
    securityProfile: {
      securityType: 'TrustedLaunch'
      uefiSettings: {
        secureBootEnabled: true
        vTpmEnabled: true
      }
    }
    networkProfile: {
      networkInterfaces: [
        {
          id: nic.id
          properties: { deleteOption: 'Delete' }
        }
      ]
    }
    diagnosticsProfile: {
      bootDiagnostics: { enabled: true }
    }
  }
}

resource autoShutdown 'Microsoft.DevTestLab/schedules@2018-09-15' = if (!empty(autoShutdownTimeUtc)) {
  name: 'shutdown-computevm-${vmName}'
  location: location
  tags: tags
  properties: {
    status: 'Enabled'
    taskType: 'ComputeVmShutdownTask'
    dailyRecurrence: { time: autoShutdownTimeUtc }
    timeZoneId: 'UTC'
    targetResourceId: vm.id
    notificationSettings: {
      status: empty(autoShutdownNotifyEmail) ? 'Disabled' : 'Enabled'
      timeInMinutes: 30
      emailRecipient: autoShutdownNotifyEmail
      notificationLocale: 'en'
    }
  }
}

// ---------- Key Vault ----------

resource kv 'Microsoft.KeyVault/vaults@2024-04-01-preview' = {
  name: kvName
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: keyVaultPurgeProtection ? true : null
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'AzureServices'
      virtualNetworkRules: [
        { id: '${vnet.id}/subnets/app' }
      ]
      ipRules: [for r in adminAllowedIpRanges: { value: r }]
    }
  }
}

resource kvVmRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(kv.id, vm.id, roleKeyVaultSecretsUser)
  scope: kv
  properties: {
    principalId: vm.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleKeyVaultSecretsUser)
  }
}

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = if (createContainerRegistry) {
  name: acrName
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: {
    adminUserEnabled: false
  }
}

// Pull only. The VM cannot push or delete images.
resource acrVmPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (createContainerRegistry) {
  name: guid(acr.id, vm.id, roleAcrPull)
  scope: acr
  properties: {
    principalId: vm.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleAcrPull)
  }
}

resource kvOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(keyVaultAdminObjectId)) {
  name: guid(kv.id, keyVaultAdminObjectId, roleKeyVaultSecretsOfficer)
  scope: kv
  properties: {
    principalId: keyVaultAdminObjectId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleKeyVaultSecretsOfficer)
  }
}

// ---------- Backup storage ----------

resource st 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: stName
  location: location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'AzureServices'
      virtualNetworkRules: [
        {
          id: '${vnet.id}/subnets/app'
          action: 'Allow'
        }
      ]
      ipRules: [for r in adminAllowedIpRanges: { value: r, action: 'Allow' }]
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: st
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: {
      enabled: true
      days: backupSoftDeleteDays
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: backupSoftDeleteDays
    }
  }
}

resource backupContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: backupContainerName
  properties: {
    publicAccess: 'None'
  }
}

// The hourly copy of photos and files (infra/files-backup.sh). It copies
// and never deletes, so deleted portal files stay here.
resource filesContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: filesContainerName
  properties: {
    publicAccess: 'None'
  }
}

// Time-based retention: nobody can overwrite or delete a blob until it is
// this old, not even with the account key. Created unlocked, so the
// policy can still be shortened or removed while it is being tested.
// Locking it is a separate, deliberate step (docs/cloud/file-backup.md).
resource filesRetention 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies@2023-05-01' = if (filesRetentionDays > 0) {
  parent: filesContainer
  name: 'default'
  properties: {
    immutabilityPeriodSinceCreationInDays: filesRetentionDays
    allowProtectedAppendWrites: false
  }
}

// pgBackRest expires its own files. This only removes old *versions*
// that overwrites and deletes leave behind, so a mistake stays
// recoverable for a while and the account does not grow forever.
resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: st
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'expire-old-versions'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['${backupContainerName}/']
            }
            actions: {
              version: {
                delete: { daysAfterCreationGreaterThan: backupVersionRetentionDays }
              }
            }
          }
        }
        // Files are never deleted here: a photo can be old and still in
        // use. Old copies only move to the cheaper tier.
        {
          name: 'files-to-cool-tier'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['${filesContainerName}/']
            }
            actions: {
              baseBlob: {
                tierToCool: { daysAfterModificationGreaterThan: 30 }
              }
            }
          }
        }
      ]
    }
  }
  dependsOn: [backupContainer, filesContainer]
}

// A custom role instead of Storage Blob Data Contributor. That built-in
// role can also delete containers, and Owner can too, so whoever takes
// over the VM could remove the whole backup container. This role reads,
// writes and deletes blobs (pgBackRest expires its own old files) and
// nothing else. Soft delete and versioning cover deleted blobs.
resource backupWriterRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'gratisgis-backup-writer')
  properties: {
    roleName: '${namePrefix} backup writer (${uniq})'
    description: 'Read, write and delete blobs in the backup container. Cannot delete the container.'
    type: 'CustomRole'
    permissions: [
      {
        // Container read is a control-plane action, not a data action.
        actions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/read'
        ]
        dataActions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/delete'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/move/action'
        ]
      }
    ]
    assignableScopes: [resourceGroup().id]
  }
}

// Assigned on the backup container only, not the whole account.
resource stVmWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(backupContainer.id, vm.id, backupWriterRole.id)
  scope: backupContainer
  properties: {
    principalId: vm.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: backupWriterRole.id
  }
}

// The file copy writes new blobs and reads them back for a restore. It
// has no delete. Writing a blob can replace an existing one (Azure has no
// create-only permission), so what stops an overwrite is the retention
// policy above, and blob versioning keeps the earlier version.
resource filesWriterRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'gratisgis-files-writer')
  properties: {
    roleName: '${namePrefix} files copy writer (${uniq})'
    description: 'Read and write blobs in the files container. Cannot delete blobs or the container.'
    type: 'CustomRole'
    permissions: [
      {
        // Container read is a control-plane action, not a data action.
        actions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/read'
        ]
        dataActions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action'
        ]
      }
    ]
    assignableScopes: [resourceGroup().id]
  }
}

resource stVmFilesWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(filesContainer.id, vm.id, filesWriterRole.id)
  scope: filesContainer
  properties: {
    principalId: vm.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: filesWriterRole.id
  }
}

// ---------- Logs ----------

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-logs'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: logRetentionDays
    workspaceCapping: {
      dailyQuotaGb: effectiveLogCapGb
    }
  }
}

resource dcr 'Microsoft.Insights/dataCollectionRules@2023-03-11' = {
  name: '${namePrefix}-dcr'
  location: location
  tags: tags
  kind: 'Linux'
  properties: {
    dataSources: {
      syslog: concat(
        [
          {
            name: 'system'
            streams: ['Microsoft-Syslog']
            facilityNames: collectContainerLogs
              ? ['auth', 'authpriv', 'cron', 'kern', 'syslog']
              : ['auth', 'authpriv', 'cron', 'kern', 'syslog', 'user']
            logLevels: ['Warning', 'Error', 'Critical', 'Alert', 'Emergency']
          }
        ],
        collectContainerLogs
          ? [
              {
                // Docker's journald driver writes container output as
                // facility user (the journal has no facility for it) at
                // priority info, and systemd units (the backup scripts)
                // log as daemon. Both are needed, at info and above, or
                // Keycloak sign-in events and the request log never arrive.
                name: 'containers'
                streams: ['Microsoft-Syslog']
                facilityNames: ['daemon', 'user']
                logLevels: ['Info', 'Notice', 'Warning', 'Error', 'Critical', 'Alert', 'Emergency']
              }
            ]
          : [
              {
                name: 'units'
                streams: ['Microsoft-Syslog']
                facilityNames: ['daemon']
                logLevels: ['Info', 'Notice', 'Warning', 'Error', 'Critical', 'Alert', 'Emergency']
              }
            ]
      )
      performanceCounters: [
        {
          name: 'basics'
          streams: ['Microsoft-Perf']
          samplingFrequencyInSeconds: 60
          counterSpecifiers: [
            'Processor(*)\\% Processor Time'
            'Memory(*)\\% Used Memory'
            'Logical Disk(*)\\% Used Space'
            'Logical Disk(*)\\Disk Reads/sec'
            'Logical Disk(*)\\Disk Writes/sec'
          ]
        }
      ]
    }
    destinations: {
      logAnalytics: [
        {
          name: 'law'
          workspaceResourceId: law.id
        }
      ]
    }
    dataFlows: [
      {
        streams: ['Microsoft-Syslog']
        destinations: ['law']
        transformKql: logTransformKql
        outputStream: 'Microsoft-Syslog'
      }
      {
        streams: ['Microsoft-Perf']
        destinations: ['law']
      }
    ]
  }
}

resource ama 'Microsoft.Compute/virtualMachines/extensions@2024-07-01' = {
  parent: vm
  name: 'AzureMonitorLinuxAgent'
  location: location
  tags: tags
  properties: {
    publisher: 'Microsoft.Azure.Monitor'
    type: 'AzureMonitorLinuxAgent'
    typeHandlerVersion: '1.0'
    autoUpgradeMinorVersion: true
    enableAutomaticUpgrade: true
    settings: {
      authentication: {
        managedIdentity: {
          'identifier-name': 'mi_res_id'
          'identifier-value': vm.id
        }
      }
    }
  }
}

resource dcra 'Microsoft.Insights/dataCollectionRuleAssociations@2023-03-11' = {
  name: '${namePrefix}-dcra'
  scope: vm
  properties: {
    dataCollectionRuleId: dcr.id
  }
  dependsOn: [ama]
}

// ---------- VM backup ----------

// API 2025-01-01 or later is needed to back up a Trusted Launch VM with a
// Standard policy. This template uses the Enhanced (V2) policy, which also
// allows a backup every 4 hours and snapshots kept up to 30 days.
resource rsv 'Microsoft.RecoveryServices/vaults@2025-02-01' = {
  name: '${namePrefix}-rsv'
  location: location
  tags: tags
  sku: {
    name: 'RS0'
    tier: 'Standard'
  }
  properties: {
    publicNetworkAccess: 'Enabled'
    securitySettings: {
      immutabilitySettings: {
        state: vaultImmutability
      }
    }
  }
}

var backupStart = '2000-01-01T${vmBackupTimeUtc}:00Z'

resource backupPolicy 'Microsoft.RecoveryServices/vaults/backupPolicies@2025-02-01' = {
  parent: rsv
  name: 'gratisgis-enhanced'
  properties: {
    backupManagementType: 'AzureIaasVM'
    policyType: 'V2'
    instantRpRetentionRangeInDays: vmBackupSnapshotDays
    // Fast-restore snapshots are kept in a resource group that Azure Backup
    // creates and names <prefix>_<region>_<number>. It is not part of this
    // deployment, so deleting the group does not remove it (see the guide).
    instantRPDetails: {
      azureBackupRGNamePrefix: '${resourceGroup().name}-snapshots'
    }
    schedulePolicy: vmBackupFrequency == 'daily'
      ? {
          schedulePolicyType: 'SimpleSchedulePolicyV2'
          scheduleRunFrequency: 'Daily'
          dailySchedule: {
            scheduleRunTimes: [backupStart]
          }
        }
      : {
          schedulePolicyType: 'SimpleSchedulePolicyV2'
          scheduleRunFrequency: 'Hourly'
          hourlySchedule: {
            interval: 4
            scheduleWindowStartTime: backupStart
            scheduleWindowDuration: 24
          }
        }
    retentionPolicy: {
      retentionPolicyType: 'LongTermRetentionPolicy'
      dailySchedule: {
        retentionTimes: [backupStart]
        retentionDuration: {
          count: vmBackupRetentionDays
          durationType: 'Days'
        }
      }
    }
    timeZone: 'UTC'
  }
}

resource vmProtection 'Microsoft.RecoveryServices/vaults/backupFabrics/protectionContainers/protectedItems@2025-02-01' = {
  name: '${rsv.name}/Azure/iaasvmcontainer;iaasvmcontainerv2;${resourceGroup().name};${vmName}/vm;iaasvmcontainerv2;${resourceGroup().name};${vmName}'
  properties: {
    protectedItemType: 'Microsoft.Compute/virtualMachines'
    policyId: backupPolicy.id
    sourceResourceId: vm.id
  }
}

// ---------- Backup alerts ----------
//
// The backup scripts print to the journal, the journal reaches Log
// Analytics as syslog (the data collection rule above), and these rules
// read it. Nothing on this VM scrapes the Prometheus files the scripts
// also write. Each backup has a rule for failure and a rule for silence,
// because a stopped timer prints nothing and would otherwise look fine.

resource alertGroup 'Microsoft.Insights/actionGroups@2023-01-01' = if (!empty(alertContactEmails)) {
  name: '${namePrefix}-backup-alerts'
  location: 'global'
  tags: tags
  properties: {
    groupShortName: 'GGBackup'
    enabled: true
    emailReceivers: [for (addr, i) in alertContactEmails: {
      name: 'contact${i}'
      emailAddress: addr
      useCommonAlertSchema: true
    }]
  }
}

// What a failing backup looks like in syslog. A systemd unit that fails
// logs "Failed with result"; the status scripts print lines that start
// with ALERT (file copy lines name "file store").
var fileFailureQuery = '''
Syslog
| where SyslogMessage has 'gg-files-backup.service' and SyslogMessage has 'Failed'
    or SyslogMessage startswith 'ALERT' and SyslogMessage has 'file store'
'''
var dbFailureQuery = '''
Syslog
| where SyslogMessage has 'gg-pitr-' and SyslogMessage has 'Failed'
    or SyslogMessage startswith 'ALERT' and SyslogMessage !has 'file store'
'''
// The status scripts print one of these lines every 5 minutes.
var fileHeartbeatQuery = '''
Syslog
| where SyslogMessage startswith 'last finished copy:'
'''
var dbHeartbeatQuery = '''
Syslog
| where SyslogMessage startswith 'archive_mode:'
'''

// Ingestion so far today against the cap (Usage is in MB), and the
// workspace's own notice that it stopped collecting.
var logCapNearQuery = 'Usage | where TimeGenerated > startofday(now()) and IsBillable == true | summarize mb = sum(Quantity) | where mb > ${effectiveLogCapGb * 819}'
var logCapHitQuery = '_LogOperation | where Category =~ "Ingestion" | where Detail contains "OverQuota"'

var backupAlertRules = concat(
  alertOnFileBackup ? [
    { key: 'files-failed', title: 'File copy failed or reports a problem', query: fileFailureQuery, op: 'GreaterThan', window: 'PT15M', every: 'PT5M' }
    { key: 'files-silent', title: 'File copy status has stopped reporting', query: fileHeartbeatQuery, op: 'LessThan', window: 'PT30M', every: 'PT10M' }
  ] : [],
  effectiveLogCapGb > 0 ? [
    { key: 'log-cap-near', title: 'Log collection is at 80 percent of the daily cap', query: logCapNearQuery, op: 'GreaterThan', window: 'P1D', every: 'PT1H' }
    { key: 'log-cap-hit', title: 'Log collection stopped at the daily cap', query: logCapHitQuery, op: 'GreaterThan', window: 'PT2H', every: 'PT15M' }
  ] : [],
  alertOnDatabaseBackup && !(flexible && vmDatabaseRetired) ? [
    { key: 'db-failed', title: 'Database backup failed or reports a problem', query: dbFailureQuery, op: 'GreaterThan', window: 'PT15M', every: 'PT5M' }
    { key: 'db-silent', title: 'Database backup status has stopped reporting', query: dbHeartbeatQuery, op: 'LessThan', window: 'PT30M', every: 'PT10M' }
  ] : []
)

resource backupAlerts 'Microsoft.Insights/scheduledQueryRules@2022-06-15' = [for r in backupAlertRules: if (!empty(alertContactEmails)) {
  name: '${namePrefix}-${r.key}'
  location: location
  tags: tags
  properties: {
    displayName: '${namePrefix}: ${r.title}'
    description: 'See docs/cloud/azure.md (Logs and monitoring) and docs/cloud/file-backup.md and backup-design.md (Monitoring).'
    enabled: true
    severity: 1
    evaluationFrequency: r.every
    windowSize: r.window
    scopes: [law.id]
    // Stateful: one email when the condition starts, and the alert
    // resolves by itself when it clears. With false the rule is stateless
    // and mails on every evaluation, every 5 to 10 minutes. Not combined
    // with muteActionsDuration: the troubleshooting guide lists the two
    // together as options that stop an alert from firing again, and the
    // template reference does not promise they work together.
    autoMitigate: true
    criteria: {
      allOf: [
        {
          query: r.query
          timeAggregation: 'Count'
          operator: r.op
          threshold: r.op == 'LessThan' ? 1 : 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    actions: {
      actionGroups: [alertGroup.id]
    }
  }
}]

// ---------- Budget ----------

resource budget 'Microsoft.Consumption/budgets@2023-11-01' = if (!empty(budgetContactEmails)) {
  name: '${namePrefix}-monthly'
  properties: {
    category: 'Cost'
    amount: budgetAmount
    timeGrain: 'Monthly'
    timePeriod: {
      startDate: budgetStartDate
    }
    notifications: {
      actual50: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 50
        thresholdType: 'Actual'
        contactEmails: budgetContactEmails
      }
      actual80: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 80
        thresholdType: 'Actual'
        contactEmails: budgetContactEmails
      }
      actual100: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 100
        thresholdType: 'Actual'
        contactEmails: budgetContactEmails
      }
    }
  }
}

// ---------- Locks ----------

// ---------- Database server (databaseMode = flexible) ----------

resource pgDnsZone 'Microsoft.Network/privateDnsZones@2024-06-01' = if (flexible) {
  name: pgDnsZoneName
  location: 'global'
  tags: tags
}

resource pgDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = if (flexible) {
  parent: pgDnsZone
  name: '${namePrefix}-vnet-link'
  location: 'global'
  tags: tags
  properties: {
    registrationEnabled: false
    virtualNetwork: { id: vnet.id }
  }
}

resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = if (flexible) {
  name: pgServerName
  location: location
  tags: tags
  sku: {
    name: pgSkuName
    tier: pgSkuTier
  }
  properties: {
    version: pgVersion
    administratorLogin: pgAdminLogin
    administratorLoginPassword: pgAdminPassword
    authConfig: {
      activeDirectoryAuth: 'Disabled'
      passwordAuth: 'Enabled'
    }
    storage: {
      storageSizeGB: pgStorageGB
      autoGrow: 'Enabled'
    }
    backup: {
      backupRetentionDays: pgBackupRetentionDays
      geoRedundantBackup: pgGeoRedundantBackup
    }
    highAvailability: { mode: pgHighAvailability }
    // Private access only: the server gets an address inside the "db"
    // subnet and a name in the private DNS zone. No public endpoint exists.
    network: {
      delegatedSubnetResourceId: '${vnet.id}/subnets/db'
      privateDnsZoneArmResourceId: pgDnsZone.id
      publicNetworkAccess: 'Disabled'
    }
  }
  dependsOn: [pgDnsLink]
}

// Extensions the portal needs have to be allowed before CREATE EXTENSION
// works (infra/init-external-db.sh runs that).
resource pgExtensions 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = if (flexible) {
  parent: pg
  name: 'azure.extensions'
  properties: {
    value: 'POSTGIS,POSTGIS_TOPOLOGY,UUID-OSSP,PGCRYPTO,PG_TRGM,BTREE_GIN,PG_PARTMAN,PG_STAT_STATEMENTS'
    source: 'user-override'
  }
}

// The planner, memory and logging settings that docker-compose.prod.yml
// gives the bundled database. Azure changes server parameters one at a
// time, so they run in sequence. A name or value the server does not
// accept stops the deployment with the parameter named; that is a trial
// finding, not a silent skip.
// Units are the server's own: work_mem and maintenance_work_mem in kB,
// effective_cache_size in 8 kB pages (393216 = 3 GB), the WAL sizes in MB.
var pgTuning = [
  { name: 'work_mem', value: '32768' }
  { name: 'maintenance_work_mem', value: '524288' }
  { name: 'effective_cache_size', value: '393216' }
  { name: 'random_page_cost', value: '1.1' }
  { name: 'effective_io_concurrency', value: '200' }
  { name: 'jit', value: 'off' }
  { name: 'max_parallel_workers_per_gather', value: '2' }
  { name: 'max_wal_size', value: '2048' }
  { name: 'min_wal_size', value: '512' }
  { name: 'temp_file_limit', value: '4194304' }
  { name: 'idle_in_transaction_session_timeout', value: '300000' }
  { name: 'track_io_timing', value: 'on' }
  { name: 'log_temp_files', value: '10240' }
  { name: 'log_lock_waits', value: 'on' }
  { name: 'log_min_duration_statement', value: '500' }
  // Slow statements are logged without their bound values (user data).
  { name: 'log_parameter_max_length', value: '0' }
  // Pin the transport rules the service already defaults to, so a click in
  // the portal cannot undo them silently.
  { name: 'require_secure_transport', value: 'on' }
  { name: 'ssl_min_protocol_version', value: 'TLSv1.2' }
  { name: 'pg_stat_statements.track', value: 'all' }
  { name: 'vacuum_cost_limit', value: '1000' }
]

@batchSize(1)
resource pgTune 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = [for t in pgTuning: if (flexible && pgApplyTuning) {
  parent: pg
  name: t.name
  properties: {
    value: t.value
    source: 'user-override'
  }
  dependsOn: [pgExtensions]
}]

// Server alerts: "the database is down" and "the database is about to fill".
// (The bundled mode's backup alerts watch the VM's backup tool; a managed
// server has no failed-backup signal, so these watch the server itself.)
resource pgAliveAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (flexible && !empty(alertContactEmails)) {
  name: '${namePrefix}-pg-down'
  location: 'global'
  tags: tags
  properties: {
    description: 'The database server is not accepting connections.'
    severity: 1
    enabled: true
    scopes: [pg.id]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'alive'
          metricName: 'is_db_alive'
          metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
          operator: 'LessThan'
          threshold: 1
          timeAggregation: 'Minimum'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [{ actionGroupId: alertGroup.id }]
  }
}

resource pgStorageAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (flexible && !empty(alertContactEmails)) {
  name: '${namePrefix}-pg-storage'
  location: 'global'
  tags: tags
  properties: {
    description: 'The database server storage is more than 85 percent full.'
    severity: 2
    enabled: true
    scopes: [pg.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'storage'
          metricName: 'storage_percent'
          metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
          operator: 'GreaterThan'
          threshold: 85
          timeAggregation: 'Maximum'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [{ actionGroupId: alertGroup.id }]
  }
}

resource pgHealthAlert 'Microsoft.Insights/activityLogAlerts@2020-10-01' = if (flexible && !empty(alertContactEmails)) {
  name: '${namePrefix}-pg-health'
  location: 'global'
  tags: tags
  properties: {
    description: 'Azure reports the database server as unavailable or degraded.'
    enabled: true
    scopes: [pg.id]
    condition: {
      allOf: [
        { field: 'category', equals: 'ResourceHealth' }
        { field: 'resourceId', equals: pg.id }
      ]
    }
    actions: { actionGroups: [{ actionGroupId: alertGroup.id }] }
  }
}

resource pgLock 'Microsoft.Authorization/locks@2020-05-01' = if (flexible && deleteLocks) {
  name: '${namePrefix}-pg-lock'
  scope: pg
  properties: {
    level: 'CanNotDelete'
    notes: 'The database holds the portal data. Remove this lock only to delete it on purpose.'
  }
}

resource stLock 'Microsoft.Authorization/locks@2020-05-01' = if (deleteLocks) {
  name: 'no-delete'
  scope: st
  properties: {
    level: 'CanNotDelete'
    notes: 'Deleting the account deletes the database backups, soft-deleted ones included.'
  }
}

resource rsvLock 'Microsoft.Authorization/locks@2020-05-01' = if (deleteLocks) {
  name: 'no-delete'
  scope: rsv
  properties: {
    level: 'CanNotDelete'
    notes: 'Deleting the vault deletes the VM backups.'
  }
}

// ---------- Outputs ----------

output vmName string = vm.name
output containerRegistryLoginServer string = createContainerRegistry ? acr!.properties.loginServer : ''
output publicIpAddress string = publicIp.properties.ipAddress
output keyVaultName string = kv.name
output backupStorageAccount string = st.name
output backupContainer string = backupContainerName
output filesStorageContainer string = filesContainerName
output logAnalyticsWorkspace string = law.name
output recoveryVault string = rsv.name
output bastionName string = createBastion ? bastion.name : ''
output databaseHost string = flexible ? pg!.properties.fullyQualifiedDomainName : ''
output databaseAdminLogin string = flexible ? pgAdminLogin : ''
