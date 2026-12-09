# One VM running the retail store via Docker Compose.
#
# Deliberately minimal: no managed databases, no cluster, no load balancer. Every
# datastore the application needs runs as a container on this box, which makes the
# whole environment one `docker compose up` and portable to any other cloud by
# swapping this file for its equivalent.

resource "azurerm_resource_group" "lab" {
  name     = var.name
  location = var.location
  tags     = var.tags
}

resource "azurerm_virtual_network" "lab" {
  name                = "${var.name}-vnet"
  address_space       = ["10.20.0.0/16"]
  location            = azurerm_resource_group.lab.location
  resource_group_name = azurerm_resource_group.lab.name
  tags                = var.tags
}

resource "azurerm_subnet" "lab" {
  name                 = "${var.name}-subnet"
  resource_group_name  = azurerm_resource_group.lab.name
  virtual_network_name = azurerm_virtual_network.lab.name
  address_prefixes     = ["10.20.1.0/24"]
}

# Only two ways in: the storefront on 80, and SSH. Everything else the stack
# publishes is either bound to loopback (Jaeger, the OTel collector) or has its
# published ports removed (see compose/lab.yml).
resource "azurerm_network_security_group" "lab" {
  name                = "${var.name}-nsg"
  location            = azurerm_resource_group.lab.location
  resource_group_name = azurerm_resource_group.lab.name
  tags                = var.tags

  security_rule {
    name                       = "http"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "80"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }

  security_rule {
    name                       = "ssh"
    priority                   = 110
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "22"
    source_address_prefix      = var.ssh_source_cidr
    destination_address_prefix = "*"
  }

  # PlayerZero reaches the Grafana MCP server here, from its own cloud. It requires SSE
  # or Streamable HTTP and explicitly rejects local stdio servers, so this has to be
  # publicly reachable rather than tunnelled.
  #
  # Open to the internet deliberately: the alternative is asking PlayerZero support to
  # confirm their egress addresses, which has someone else's turnaround time in it. The
  # protection is the bearer token mcp-grafana enforces (unauthenticated requests get a
  # 401), not the firewall. Narrow this to their addresses once known.
  security_rule {
    name                       = "mcp"
    priority                   = 120
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "8000"
    source_address_prefix      = var.mcp_source_cidr
    destination_address_prefix = "*"
  }
}

# Standard SKU + Static. Basic SKU public IPs were retired in September 2025, so
# this is not optional; it bills at roughly $3.65/month.
resource "azurerm_public_ip" "lab" {
  name                = "${var.name}-ip"
  location            = azurerm_resource_group.lab.location
  resource_group_name = azurerm_resource_group.lab.name
  allocation_method   = "Static"
  sku                 = "Standard"
  domain_name_label   = var.name
  tags                = var.tags
}

resource "azurerm_network_interface" "lab" {
  name                = "${var.name}-nic"
  location            = azurerm_resource_group.lab.location
  resource_group_name = azurerm_resource_group.lab.name
  tags                = var.tags

  ip_configuration {
    name                          = "internal"
    subnet_id                     = azurerm_subnet.lab.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.lab.id
  }
}

resource "azurerm_network_interface_security_group_association" "lab" {
  network_interface_id      = azurerm_network_interface.lab.id
  network_security_group_id = azurerm_network_security_group.lab.id
}

resource "azurerm_linux_virtual_machine" "lab" {
  name                            = "${var.name}-vm"
  resource_group_name             = azurerm_resource_group.lab.name
  location                        = azurerm_resource_group.lab.location
  size                            = var.vm_size
  admin_username                  = var.admin_username
  disable_password_authentication = true
  network_interface_ids           = [azurerm_network_interface.lab.id]
  tags                            = var.tags

  admin_ssh_key {
    username   = var.admin_username
    public_key = file(pathexpand(var.ssh_public_key_path))
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
    disk_size_gb         = var.os_disk_size_gb
  }

  # x86_64 Ubuntu. Must stay in step with var.vm_size — an arm64 size needs the
  # "server-arm64" sku instead, and a mismatch fails at apply with an unhelpful error.
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  custom_data = base64encode(file("${path.module}/cloud-init.yaml"))
}
