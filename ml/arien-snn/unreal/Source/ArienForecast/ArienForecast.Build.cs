// ARIEN forecast module for the UE5 twin. Add "ArienForecast" to the .uproject Modules, and enable the
// NNE + NNERuntimeORT plugins only if you use UArienSnnNNE (delete ArienSnnNNE.* otherwise).
using UnrealBuildTool;

public class ArienForecast : ModuleRules
{
	public ArienForecast(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		PublicDependencyModuleNames.AddRange(new[] { "Core", "CoreUObject", "Engine" });
		PrivateDependencyModuleNames.AddRange(new[] { "HTTP", "Json", "NNE" });
	}
}
