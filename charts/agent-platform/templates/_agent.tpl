{{/*
ServiceAccount that provisioned agent pods run as.
*/}}
{{- define "agent-platform.agent.serviceaccount" -}}
{{- if and .Values.agent.provisioning.enabled .Values.agent.provisioning.serviceAccount.create }}
# ServiceAccount that PROVISIONED agent pods run as (HD-4.2). Separate from the
# admin ServiceAccount: the admin SA holds the agent-provisioning RBAC (create
# Deployments/Secrets), while this SA is the identity the agent workloads
# themselves assume. Gated on agent.provisioning.enabled + a create flag.
# Lives in the agent namespace (agent.provisioning.namespace when set, else the
# release namespace): provisioned pods are created there and Kubernetes refuses
# to schedule a pod whose serviceAccountName is missing from its own namespace.
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ include "agent-platform.agent.serviceAccountName" . }}
  namespace: {{ .Values.agent.provisioning.namespace | default .Release.Namespace | quote }}
  labels:
    {{- include "agent-platform.agent.labels" . | nindent 4 }}
  {{- with .Values.agent.provisioning.serviceAccount.annotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end }}
{{- end }}

{{/*
Agent-provisioning RBAC (Role/RoleBinding in the provisioning namespace).
*/}}
{{- define "agent-platform.agent.provisioningRbac" -}}
{{- if .Values.agent.provisioning.enabled }}
# Agent-provisioning RBAC (HD-4.2 / K8S-NS-1.1). Gated on agent.provisioning.enabled
# (default false → this file renders nothing and the admin service stays in Noop mode).
#
# Always a namespace-scoped Role + RoleBinding, created in the namespace the admin service
# provisions into: agent.provisioning.namespace when set (cross-namespace mode), else the
# release namespace. The RoleBinding subject is the admin ServiceAccount in the release
# namespace, so cross-namespace provisioning needs no cluster-scoped RBAC.
# The verb set is exactly what the provisioner (HD-1.3 KubernetesAgentProvisioner /
# HD-1.4 wiring) exercises: create + get + list + patch + update + delete on
# Deployments (apps) — patch/update are required by the reconcile path, which
# strategic-merge-patches existing Deployments — and create + get + delete on
# Secrets (core), PersistentVolumeClaims (core) and ServiceAccounts (core), and
# create + get + list + patch + delete on Services (core) and NetworkPolicies
# (networking.k8s.io), which the provisioner reconciles by label selector.
{{- $ns := default .Release.Namespace .Values.agent.provisioning.namespace }}
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: {{ include "agent-platform.admin.fullname" . }}-agent-provisioner
  namespace: {{ $ns }}
  labels:
    {{- include "agent-platform.admin.labels" . | nindent 4 }}
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["create", "get", "list", "patch", "update", "delete"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create", "get", "delete"]
  - apiGroups: [""]
    resources: ["persistentvolumeclaims"]
    verbs: ["create", "get", "delete"]
  - apiGroups: [""]
    resources: ["serviceaccounts"]
    verbs: ["create", "get", "delete"]
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["create", "get", "list", "patch", "delete"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["create", "get", "list", "patch", "delete"]
---
# RoleBinding granting the admin ServiceAccount (release namespace) the Role above.
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: {{ include "agent-platform.admin.fullname" . }}-agent-provisioner
  namespace: {{ $ns }}
  labels:
    {{- include "agent-platform.admin.labels" . | nindent 4 }}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: {{ include "agent-platform.admin.fullname" . }}-agent-provisioner
subjects:
  - kind: ServiceAccount
    name: {{ include "agent-platform.admin.serviceAccountName" . }}
    namespace: {{ .Release.Namespace }}
{{- end }}
{{- end }}

{{/*
Managed Claude Code policy ConfigMap for provisioned agent pods.
*/}}
{{- define "agent-platform.agent.claudePolicyConfigMap" -}}
{{- /*
Managed Claude Code policy for provisioned agent pods (ACP-2.1). Renders only
when agent.provisioning.claudePolicy.enabled. The admin provisioner mounts the
single key managed-settings.json at /etc/claude-code in agent pods (name and
hash are handed over via the admin Deployment env). Lives in the provisioning
namespace when set, else the release namespace.

agent-platform.validate.claudePolicy is included unconditionally so the guards fire
on every render of this file, even when the policy is disabled.
*/}}
{{- include "agent-platform.validate.claudePolicy" . }}
{{- if .Values.agent.provisioning.claudePolicy.enabled }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ include "agent-platform.agent.claudePolicy.configMapName" . }}
  namespace: {{ .Values.agent.provisioning.namespace | default .Release.Namespace | quote }}
  labels:
    {{- include "agent-platform.admin.labels" . | nindent 4 }}
data:
  managed-settings.json: |-
    {{- include "agent-platform.agent.claudePolicy.json" . | nindent 4 }}
{{- end }}
{{- end }}
