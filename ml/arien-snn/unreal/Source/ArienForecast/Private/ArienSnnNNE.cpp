// OPTIONAL in-engine runner for arien_snn1.onnx. Targets UE 5.5-5.7. Not compiled or run yet.

#include "ArienSnnNNE.h"

#include "NNE.h"
#include "NNEModelData.h"
#include "NNERuntimeCPU.h"

bool UArienSnnNNE::Init()
{
	if (!ModelData) { UE_LOG(LogTemp, Error, TEXT("ARIEN SNN: no model asset")); return false; }
	TWeakInterfacePtr<INNERuntimeCPU> Runtime = UE::NNE::GetRuntime<INNERuntimeCPU>(FString(TEXT("NNERuntimeORTCpu")));
	if (!Runtime.IsValid()) { UE_LOG(LogTemp, Error, TEXT("ARIEN SNN: NNERuntimeORTCpu not available (enable the NNERuntimeORT plugin)")); return false; }
	TSharedPtr<UE::NNE::IModelCPU> Model = Runtime->CreateModelCPU(ModelData);
	if (!Model.IsValid()) { UE_LOG(LogTemp, Error, TEXT("ARIEN SNN: could not create model")); return false; }
	Instance = Model->CreateModelInstanceCPU();
	return Instance.IsValid();
}

bool UArienSnnNNE::Run(const TArray<float>& Features, int32 Days, TArray<float>& OutYield)
{
	if (!Instance.IsValid() || Days <= 0 || Features.Num() != Days * HoursPerDay * NumFeatures) { return false; }
	const UE::NNE::FTensorShape Shape = UE::NNE::FTensorShape::Make({ (uint32)Days, (uint32)HoursPerDay, (uint32)NumFeatures });
	if (Instance->SetInputTensorShapes({ Shape }) != UE::NNE::EResultStatus::Ok) { return false; }
	OutYield.SetNumZeroed(Days * HoursPerDay);
	UE::NNE::FTensorBindingCPU In{ (void*)Features.GetData(), (uint64)Features.Num() * sizeof(float) };
	UE::NNE::FTensorBindingCPU Out{ (void*)OutYield.GetData(), (uint64)OutYield.Num() * sizeof(float) };
	if (Instance->RunSync({ In }, { Out }) != UE::NNE::IModelInstanceCPU::ERunSyncStatus::Ok) { return false; }
	for (float& Y : OutYield) { Y = FMath::Clamp(Y, 0.f, 1.1f); }
	return true;
}
