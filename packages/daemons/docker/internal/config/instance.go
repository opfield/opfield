package config

import (
	"fmt"
	"os"
	"strings"

	"gopkg.in/yaml.v3"
)

// InstanceEnv names the docker-daemon instance a process runs as. A host can run one docker-daemon per role (docker,
// storage, builder), each enrolled as its own node: the first one keeps the paths docker-daemon always had (the empty
// instance), every further one is named after its role and has its own configuration, state, service and binary.
const InstanceEnv = "DOCKER_DAEMON_INSTANCE"

// Instance is "" for the host's first docker-daemon, else the role the instance was installed for.
type Instance string

// ParseInstance checks an instance name.
func ParseInstance(name string) (Instance, error) {
	switch name = strings.TrimSpace(name); name {
	case "", "docker", "storage", "builder":
		return Instance(name), nil
	default:
		return "", fmt.Errorf("%s must be empty, docker, storage, or builder", InstanceEnv)
	}
}

// CurrentInstance is the instance this process runs as (InstanceEnv).
func CurrentInstance() (Instance, error) {
	return ParseInstance(os.Getenv(InstanceEnv))
}

// Name is the base name of everything the instance owns: docker-daemon, or docker-daemon-<role>.
func (i Instance) Name() string {
	if i == "" {
		return "docker-daemon"
	}
	return "docker-daemon-" + string(i)
}

func (i Instance) ConfigDir() string  { return "/etc/" + i.Name() }
func (i Instance) ConfigPath() string { return i.ConfigDir() + "/config.yaml" }
func (i Instance) StateDir() string   { return "/var/lib/" + i.Name() }

// ServiceName is the instance's systemd unit.
func (i Instance) ServiceName() string { return i.Name() + ".service" }

// BinaryPath is the binary the instance's service runs: each instance updates and rolls back its own copy.
func (i Instance) BinaryPath() string { return "/usr/local/bin/" + i.Name() }

// instances are every instance a host can run.
var instances = []Instance{"", "docker", "storage", "builder"}

// configRoot is "" on a host; tests point it at a directory.
var configRoot = ""

// SharesEngineWithDockerProfile reports whether another docker-daemon instance of this host runs the docker profile.
// The storage profile then shares its Docker Engine with user workloads and leaves what is not its own alone.
func SharesEngineWithDockerProfile(own Instance) bool {
	for _, instance := range instances {
		if instance == own {
			continue
		}
		data, err := os.ReadFile(configRoot + instance.ConfigPath())
		if err != nil {
			continue
		}
		var other struct {
			Docker struct {
				Mode string `yaml:"mode"`
			} `yaml:"docker"`
		}
		if yaml.Unmarshal(data, &other) == nil && other.Docker.Mode == "" {
			return true
		}
	}
	return false
}
