/** The mapping the set-up screen would send without any corrections. */
export async function suggestedPlan(user) {
  const m = (await user.get('/api/crm/mapping')).json()
  return Object.fromEntries(m.funnels.map(({ code }) => {
    const pipelineId = m.chosen[code]
    return [code, { pipelineId, stages: pipelineId ? m.suggestions[code][pipelineId] : {} }]
  }))
}
