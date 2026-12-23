/**
 * runtime/credential-broker-gh-owner.fixtures.ts
 *
 * Requests the real `gh` (2.106.1, Linux) sent through `http_unix_socket` to a
 * recording socket, for the repo `acme/app` (made-up names). Bodies are
 * verbatim except the issue comment's subject ID, which the recorder's fake
 * response had filled with a dummy. The last entries are the write shapes the
 * spike recorded (docs/credential-broker-gh-spike.md) that this recording did
 * not reach (`pr merge --auto`, a REST write), built in the same form.
 *
 * `names` is what the request names: an owner, node IDs only, or schema
 * introspection only.
 */

export type RecordedGhTarget =
  | { owner: string }
  | { ids: string[] }
  | { introspection: true };

export interface RecordedGhRequest {
  /** The gh command that sent it. */
  command: string;
  method: string;
  path: string;
  search: string;
  /** The JSON body of a GraphQL request. */
  body?: string;
  names: RecordedGhTarget;
}

export const RECORDED_GH_REQUESTS: RecordedGhRequest[] = [
  {
    command: "gh pr view",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {url,number,title,state,body,author{login,...on User{id,name}},autoMergeRequest {authorEmail,commitBody,commitHeadline,mergeMethod,enabledAt,enabledBy{login,...on User{id,name}}},isDraft,maintainerCanModify,mergeable,additions,deletions,commits{totalCount},baseRefName,headRefName,headRepositoryOwner{id,login,...on User{name}},headRepository{id,name,nameWithOwner},isCrossRepository,reviewRequests(first: 100) {nodes {requestedReviewer {__typename,...on User{login,name},...on Bot{login},...on Team{organization{login}name,slug}}}},reviews(first: 100) {nodes {id,author{login},authorAssociation,submittedAt,body,state,commit{oid},reactionGroups{content,users{totalCount}}}pageInfo{hasNextPage,endCursor}totalCount},assignees(first:100){nodes{id,login,name,databaseId},totalCount},labels(first:100){nodes{id,name,description,color},totalCount},milestone{number,title,description,dueOn},comments(first: 100) {nodes {id,author{login,...on User{id,name}},authorAssociation,body,createdAt,includesCreatedEdit,isMinimized,minimizedReason,reactionGroups{content,users{totalCount}},url,viewerDidAuthor},pageInfo{hasNextPage,endCursor},totalCount},reactionGroups{content,users{totalCount}},createdAt,statusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100) {nodes {__typename...on StatusContext {context,state,targetUrl,createdAt,description},...on CheckRun {name,checkSuite{workflowRun{workflow{name}}},status,conclusion,startedAt,completedAt,detailsUrl}},pageInfo{hasNextPage,endCursor}}}}}},id}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr list",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"fragment pr on PullRequest{number,title,state,url,headRefName,headRepositoryOwner{id,login,...on User{name}},isCrossRepository,isDraft,createdAt}\\n\\t\\tquery PullRequestList(\\n\\t\\t\\t$owner: String!,\\n\\t\\t\\t$repo: String!,\\n\\t\\t\\t$limit: Int!,\\n\\t\\t\\t$endCursor: String,\\n\\t\\t\\t$baseBranch: String,\\n\\t\\t\\t$headBranch: String,\\n\\t\\t\\t$state: [PullRequestState!] = OPEN\\n\\t\\t) {\\n\\t\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\t\\tpullRequests(\\n\\t\\t\\t\\t\\tstates: $state,\\n\\t\\t\\t\\t\\tbaseRefName: $baseBranch,\\n\\t\\t\\t\\t\\theadRefName: $headBranch,\\n\\t\\t\\t\\t\\tfirst: $limit,\\n\\t\\t\\t\\t\\tafter: $endCursor,\\n\\t\\t\\t\\t\\torderBy: {field: CREATED_AT, direction: DESC}\\n\\t\\t\\t\\t) {\\n\\t\\t\\t\\t\\ttotalCount\\n\\t\\t\\t\\t\\tnodes {\\n\\t\\t\\t\\t\\t\\t...pr\\n\\t\\t\\t\\t\\t}\\n\\t\\t\\t\\t\\tpageInfo {\\n\\t\\t\\t\\t\\t\\thasNextPage\\n\\t\\t\\t\\t\\t\\tendCursor\\n\\t\\t\\t\\t\\t}\\n\\t\\t\\t\\t}\\n\\t\\t\\t}\\n\\t\\t}","variables":{"limit":30,"owner":"acme","repo":"app","state":["OPEN"]}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr checks",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {number,headRefName,id}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr checks",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query PullRequest_fields2{WorkflowRun: __type(name: \\"WorkflowRun\\"){fields(includeDeprecated: true){name}}}"}',
    names: { introspection: true },
  },
  {
    command: "gh pr checks",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query PullRequest_fields{PullRequest: __type(name: \\"PullRequest\\"){fields(includeDeprecated: true){name}},StatusCheckRollupContextConnection: __type(name: \\"StatusCheckRollupContextConnection\\"){fields(includeDeprecated: true){name}}}"}',
    names: { introspection: true },
  },
  {
    command: "gh pr checks",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestStatusChecks($id: ID!, $endCursor: String) {\\n\\t\\tnode(id: $id) {\\n\\t\\t\\t...on PullRequest {\\n\\t\\t\\t\\tstatusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100,after:$endCursor) {nodes {__typename...on StatusContext {context,state,targetUrl,createdAt,description,isRequired(pullRequestId: $id)},...on CheckRun {name,checkSuite{workflowRun{workflow{name}}},status,conclusion,startedAt,completedAt,detailsUrl,isRequired(pullRequestId: $id)}},pageInfo{hasNextPage,endCursor}}}}}}\\n\\t\\t\\t}\\n\\t\\t}\\n\\t}","variables":{"id":"PR_kwDOAbc123"}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr diff",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {number,id}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr diff",
    method: "GET",
    path: "/repos/acme/app/pulls/1",
    search: "",
    names: { owner: "acme" },
  },
  {
    command: "gh repo view",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query RepositoryInfo($owner: String!, $name: String!) {\\n\\t\\trepository(owner: $owner, name: $name) {name,owner{id,login},description}\\n\\t}","variables":{"name":"app","owner":"acme"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh repo view",
    method: "GET",
    path: "/repos/acme/app/readme",
    search: "",
    names: { owner: "acme" },
  },
  {
    command: "gh pr comment",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {id,url,number}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr comment",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation CommentCreate($input:AddCommentInput!){addComment(input: $input){commentEdge{node{url}}}}","variables":{"input":{"subjectId":"PR_kwDOAbc123","body":"hi"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr review",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {id,number}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr review",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation PullRequestReviewAdd($input:AddPullRequestReviewInput!){addPullRequestReview(input:$input){clientMutationId}}","variables":{"input":{"pullRequestId":"PR_kwDOAbc123","body":"","event":"APPROVE"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr edit",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {id,author{login,...on User{id,name}},url,title,body,baseRefName,reviewRequests(first: 100) {nodes {requestedReviewer {__typename,...on User{login,name},...on Bot{login},...on Team{organization{login}name,slug}}}},labels(first:100){nodes{id,name,description,color},totalCount},milestone{number,title,description,dueOn},assignedActors(first: 10) {nodes {...on User {id,login,name,__typename}...on Bot {id,login,__typename}},totalCount},number}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr edit",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query PullRequestProjectItems($endCursor:String$name:String!$number:Int!$owner:String!){repository(owner: $owner, name: $name){pullRequest(number: $number){projectItems(first: 100, after: $endCursor){totalCount,nodes{id,project{id,title},status:fieldValueByName(name: \\"Status\\"){... on ProjectV2ItemFieldSingleSelectValue{optionId,name}}},pageInfo{hasNextPage,endCursor}}}}}","variables":{"endCursor":null,"name":"app","number":1,"owner":"acme"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr edit",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation PullRequestUpdate($input:UpdatePullRequestInput!){updatePullRequest(input: $input){__typename}}","variables":{"input":{"pullRequestId":"PR_kwDOAbc123","title":"x"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr ready --undo",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {id,number,state,isDraft}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr ready --undo",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation ConvertPullRequestToDraft($input:ConvertPullRequestToDraftInput!){convertPullRequestToDraft(input: $input){pullRequest{id}}}","variables":{"input":{"pullRequestId":"PR_kwDOAbc123"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr merge",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query PullRequest_fields2{WorkflowRun: __type(name: \\"WorkflowRun\\"){fields(includeDeprecated: true){name}}}"}',
    names: { introspection: true },
  },
  {
    command: "gh pr merge",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query PullRequest_fields{PullRequest: __type(name: \\"PullRequest\\"){fields(includeDeprecated: true){name}},StatusCheckRollupContextConnection: __type(name: \\"StatusCheckRollupContextConnection\\"){fields(includeDeprecated: true){name}}}"}',
    names: { introspection: true },
  },
  {
    command: "gh pr merge",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {id,number,state,title,commits(last:1){nodes{commit{oid}}},mergeStateStatus,headRefName,baseRefName,headRefOid,isCrossRepository}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr merge",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation PullRequestMerge($input:MergePullRequestInput!){mergePullRequest(input: $input){clientMutationId}}","variables":{"input":{"pullRequestId":"PR_kwDOAbc123","mergeMethod":"SQUASH"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh pr create",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tfragment repo on Repository {\\n\\t\\tid\\n\\t\\tdatabaseId\\n\\t\\tname\\n\\t\\towner { login }\\n\\t\\tsshUrl\\n\\t\\thasIssuesEnabled\\n\\t\\tdescription\\n\\t\\thasWikiEnabled\\n\\t\\tviewerPermission\\n\\t\\tdefaultBranchRef {\\n\\t\\t\\tname\\n\\t\\t}\\n\\t}\\n\\n\\tquery RepositoryInfo($owner: String!, $name: String!) {\\n\\t\\trepository(owner: $owner, name: $name) {\\n\\t\\t\\t...repo\\n\\t\\t\\tparent {\\n\\t\\t\\t\\t...repo\\n\\t\\t\\t}\\n\\t\\t\\tmergeCommitAllowed\\n\\t\\t\\trebaseMergeAllowed\\n\\t\\t\\tsquashMergeAllowed\\n\\t\\t}\\n\\t}","variables":{"name":"app","owner":"acme"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr create",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestForBranch($owner: String!, $repo: String!, $headRefName: String!, $states: [PullRequestState!]) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequests(headRefName: $headRefName, states: $states, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) {\\n\\t\\t\\t\\tnodes {url,id,number,state,baseRefName,headRefName,isCrossRepository,headRepositoryOwner{id,login,...on User{name}}}\\n\\t\\t\\t}\\n\\t\\t\\tdefaultBranchRef { name }\\n\\t\\t}\\n\\t}","variables":{"headRefName":"feat","owner":"acme","repo":"app","states":["OPEN"]}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr create",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\t\\tmutation PullRequestCreate($input: CreatePullRequestInput!) {\\n\\t\\t\\tcreatePullRequest(input: $input) {\\n\\t\\t\\t\\tpullRequest {\\n\\t\\t\\t\\t\\tid\\n\\t\\t\\t\\t\\turl\\n\\t\\t\\t\\t}\\n\\t\\t\\t}\\n\\t}","variables":{"input":{"baseRefName":"main","body":"b","draft":false,"headRefName":"feat","maintainerCanModify":true,"repositoryId":"R_kgDOAbc","title":"t"}}}',
    names: { ids: ["R_kgDOAbc"] },
  },
  {
    command: "gh pr close",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\tpullRequest(number: $pr_number) {state,number,title,isCrossRepository,headRefName,id}\\n\\t\\t}\\n\\t}","variables":{"owner":"acme","pr_number":1,"repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr close",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation PullRequestClose($input:ClosePullRequestInput!){closePullRequest(input: $input){pullRequest{id}}}","variables":{"input":{"pullRequestId":"PR_kwDOAbc123"}}}',
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh issue comment",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\tquery IssueByNumber($owner: String!, $repo: String!, $number: Int!) {\\n\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\thasIssuesEnabled\\n\\t\\t\\tissue: issueOrPullRequest(number: $number) {\\n\\t\\t\\t\\t__typename\\n\\t\\t\\t\\t...on Issue{id,url}\\n\\t\\t\\t\\t...on PullRequest{id,url}\\n\\t\\t\\t}\\n\\t\\t}\\n\\t}","variables":{"number":1,"owner":"acme","repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh issue comment",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"mutation CommentCreate($input:AddCommentInput!){addComment(input: $input){commentEdge{node{url}}}}","variables":{"input":{"subjectId":"I_kwDOAbc456","body":"hi"}}}',
    names: { ids: ["I_kwDOAbc456"] },
  },
  {
    command: "gh search prs",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query SearchType_enumValues{SearchType: __type(name: \\"SearchType\\"){enumValues(includeDeprecated: true){name}}}"}',
    names: { introspection: true },
  },
  {
    command: "gh search prs",
    method: "GET",
    path: "/search/issues",
    search: "?page=1&per_page=30&q=%28+foo+%29+type%3Apr+user%3Aacme",
    names: { owner: "acme" },
  },
  {
    command: "gh run list",
    method: "GET",
    path: "/repos/acme/app/actions/runs",
    search: "?exclude_pull_requests=true&per_page=20",
    names: { owner: "acme" },
  },
  {
    command: "gh run view",
    method: "GET",
    path: "/repos/acme/app/actions/runs/5",
    search: "?exclude_pull_requests=true",
    names: { owner: "acme" },
  },
  {
    command: "gh run view",
    method: "GET",
    path: "/repos/acme/app/actions/workflows/0",
    search: "",
    names: { owner: "acme" },
  },
  {
    command: "gh run view",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"\\n\\t\\tquery PullRequestForRun($owner: String!, $repo: String!, $headRefName: String!) {\\n\\t\\t\\trepository(owner: $owner, name: $repo) {\\n\\t\\t\\t\\tpullRequests(headRefName: $headRefName, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) {\\n\\t\\t\\t\\t\\tnodes {\\n\\t\\t\\t\\t\\t\\tnumber\\n\\t\\t\\t\\t\\t\\theadRepository {\\n\\t\\t\\t\\t\\t\\t\\towner {\\n\\t\\t\\t\\t\\t\\t\\t\\tlogin\\n\\t\\t\\t\\t\\t\\t\\t}\\n\\t\\t\\t\\t\\t\\t\\tname\\n\\t\\t\\t\\t\\t\\t}\\n\\t\\t\\t\\t\\t}\\n\\t\\t\\t\\t}\\n\\t\\t\\t}\\n\\t\\t}","variables":{"headRefName":"","owner":"acme","repo":"app"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh run view",
    method: "GET",
    path: "/repos/acme/app/actions/runs/0/artifacts",
    search: "?per_page=100",
    names: { owner: "acme" },
  },
  {
    command: "gh api graphql",
    method: "POST",
    path: "/graphql",
    search: "",
    body: '{"query":"query($o:String!){repository(owner:$o,name:\\"app\\"){id}}","variables":{"o":"acme"}}',
    names: { owner: "acme" },
  },
  {
    command: "gh pr merge --auto",
    method: "POST",
    path: "/graphql",
    search: "",
    body: JSON.stringify({
      query:
        "mutation PullRequestAutoMerge($input:EnablePullRequestAutoMergeInput!){enablePullRequestAutoMerge(input: $input){clientMutationId}}",
      variables: {
        input: { pullRequestId: "PR_kwDOAbc123", mergeMethod: "SQUASH" },
      },
    }),
    names: { ids: ["PR_kwDOAbc123"] },
  },
  {
    command: "gh api -X POST repos/acme/app/issues/1/comments",
    method: "POST",
    path: "/repos/acme/app/issues/1/comments",
    search: "",
    names: { owner: "acme" },
  },
];
